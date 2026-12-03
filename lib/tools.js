/**
 * The four pmr tool definitions. M1 shipped pmr.getStatus/pmr.markdown;
 * M2 adds pmr.render (version-chained HTML delivery). pmr.preview lands in
 * M3 and is the only producer of the hash registrations render verifies.
 *
 * Every value a card needs crosses the durable boundary through
 * output.presentationMeta(args, value), which must stay pure: derived only
 * from the call's arguments and canonical value, never from ambient state or
 * clocks, so replayed sessions re-derive identical metadata. The render value
 * therefore carries the html body (bounded by maxInlineBytes) even though the
 * model-facing content is only a compact confirmation.
 * @module dsh-pmr/tools
 */

import { spawn } from "node:child_process"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { defineTool } from "@deepseek-ai/dsh-tools"

import { projectDraftDir } from "./drafts.js"
import { buildStatusValue, GET_STATUS_DESCRIPTION, MARKDOWN_DESCRIPTION, PREVIEW_DESCRIPTION, RENDER_DESCRIPTION } from "./guide.js"
import { createSessionState, nextVersion, readContent, requireEducated, requirePreviewMatch, sessionCwd, sessionKey, sha256Hex } from "./state.js"

const textBlock = (text) => [{ type: "text", text }]

/** Absolute worker entry next to this package's lib/ directory. */
const WORKER_URL = new URL("../preview-worker/worker.mjs", import.meta.url)

/**
 * Real preview runner: spawns the one-shot Bun.WebView worker and parses its
 * stdout JSON. The host owns the timeout and always reaps the child.
 * @param {object} config - effective plugin config (bun path, timeout, size).
 * @returns {(html: string, signal?: AbortSignal) => Promise<object>} runner.
 */
export function createPreviewRunner(config) {
	return async (html, signal) => {
		const dir = join(tmpdir(), "pmr-previews")
		await mkdir(dir, { recursive: true })
		const sha = sha256Hex(html)
		const pngPath = join(dir, `${sha}.png`)
		const darkPngPath = join(dir, `${sha}.dark.png`)
		const spec = JSON.stringify({
			html,
			width: config.cardWidthPx,
			height: config.previewHeightPx,
			maxCaptureHeight: config.previewMaxCaptureHeightPx ?? 4096,
			dpr: config.previewDpr,
			timeoutMs: config.previewTimeoutMs,
			pngPath,
			darkPngPath
		})
		return await new Promise((resolve, reject) => {
			const child = spawn(config.bunPath, [WORKER_URL.pathname, spec], {
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, NO_COLOR: "1" }
			})
			let stdout = ""
			let settled = false
			const finish = (fn) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				fn()
			}
			const timer = setTimeout(() => {
				child.kill("SIGKILL")
				finish(() => reject(new Error(`preview worker timed out after ${config.previewTimeoutMs}ms`)))
			}, config.previewTimeoutMs)
			const onAbort = () => {
				child.kill("SIGKILL")
				finish(() => reject(new Error("preview aborted")))
			}
			signal?.addEventListener("abort", onAbort, { once: true })
			child.stdout.on("data", (chunk) => { stdout += String(chunk) })
			child.on("error", (error) => finish(() => reject(new Error(`preview worker spawn failed: ${error.message}`))))
			child.on("close", () => {
				signal?.removeEventListener("abort", onAbort)
				const lines = stdout.trim().split("\n")
				for (let index = lines.length - 1; index >= 0; index -= 1) {
					const line = lines[index]
					if (line.startsWith("{")) {
						try {
							const parsed = JSON.parse(line)
							finish(() => (parsed.ok === true ? resolve({ ...parsed, pngPath, darkPngPath }) : reject(new Error(`preview render failed: ${parsed.error ?? "unknown"}`))))
							return
						} catch {
							/* try the next line */
						}
					}
				}
				finish(() => reject(new Error("preview worker produced no JSON result")))
			})
		})
	}
}

/**
 * Step-time availability condition shared by pmr.preview/pmr.render: the
 * routed model must declare image input. Fail-closed on unknown routes,
 * mirroring read_image's stance. Never throws (a throwing when kills the
 * whole turn with TOOL_ACTIVATION_FAILED).
 *
 * The activation context's modelSelection is authoritative, but hosts differ
 * in what they hand to when callbacks; agent.options and the session's
 * request header are consulted as fallbacks before giving up. Configured
 * visionModelPatterns (exact id or *-suffix) force vision on regardless of
 * catalog metadata, so a provider's modality listing can never lock the
 * render channel out. The decision is logged once per distinct outcome.
 */
function visionWhen(ctx, config) {
	let lastLog = undefined
	const routeOf = (context) => {
		const selection = context?.modelSelection
		const agent = context?.agent
		const header = agent?.session?.requestHeader?.()
		return {
			provider:
				selection?.provider ?? agent?.options?.provider ?? header?.config?.provider ?? null,
			model:
				selection?.model ?? agent?.options?.model ?? header?.config?.model ?? null
		}
	}
	const matchesPattern = (model) => {
		for (const pattern of config.visionModelPatterns) {
			if (pattern.startsWith("*") ? model.endsWith(pattern.slice(1)) : model === pattern) {
				return true
			}
		}
		return false
	}
	return async (context) => {
		let allowed = false
		let reason = ""
		try {
			const { provider, model } = routeOf(context)
			if (typeof model === "string" && matchesPattern(model)) {
				allowed = true
				reason = "pattern"
			} else if (typeof provider === "string" && typeof model === "string" && provider.length > 0 && model.length > 0) {
				const info = await ctx.llm?.resolveModelInfo?.(provider, model)
				allowed = Array.isArray(info?.inputModalities) && info.inputModalities.includes("image")
				reason = "modalities=" + JSON.stringify(info?.inputModalities ?? null)
			} else {
				reason = "unresolvable-route provider=" + String(provider) + " model=" + String(model)
			}
		} catch (error) {
			reason = "resolution-failed " + String(error?.message ?? error)
		}
		const key = String(allowed) + "|" + reason
		if (key !== lastLog) {
			lastLog = key
			try {
				ctx.logger?.info?.("[dsh-pmr] vision gate -> %s (%s)", allowed, reason)
			} catch {
				/* logging is best-effort */
			}
		}
		return allowed
	}
}

/**
 * Register the pmr tool family on one context.
 * @param {object} options
 * @param {object} options.ctx - cordis context (tools + llm services).
 * @param {object} options.config - effective plugin config.
 * @param {() => Promise<boolean>} options.resolveVision - routed-model image capability.
 * @returns {{stateFor: (session: object) => object}} session-state access for tests.
 */
export function registerPmrTools({ ctx, config, resolveVision, runPreview }) {
	/** Per-session state keyed by live session object identity. */
	const sessionStates = new WeakMap()
	const stateFor = (session) => {
		let state = sessionStates.get(session)
		if (state === undefined) {
			state = createSessionState()
			sessionStates.set(session, state)
		}
		return state
	}

	const preview = runPreview ?? createPreviewRunner(config)
	/**
	 * Single source of truth for capability reporting: the step-time when
	 * gate writes its decision here during step preparation (before any tool
	 * executes in that step), and pmr.getStatus reports the same value. This
	 * keeps "what the protocol advertises" and "what is actually registered"
	 * from diverging when the execute-time route resolution disagrees with
	 * the step's modelSelection.
	 */
	const visionDecision = { value: undefined }
	const gate = visionWhen(ctx, config)
	const gated = async (context) => {
		const allowed = await gate(context)
		visionDecision.value = allowed
		return allowed
	}

	ctx.tools.register(defineTool({
		name: "pmr.getStatus",
		description: GET_STATUS_DESCRIPTION,
		parameters: {},
		output: {
			schema: {
				type: "json"
			},
			render: (_args, value) => textBlock(JSON.stringify(value, null, 2))
		},
		isConcurrencySafe: () => true,
		async execute(_args, exec) {
			const state = stateFor(exec.agent?.session ?? {})
			state.draftDir = await projectDraftDir(sessionCwd(exec.agent), config.storageRoot)
			state.educated = true
			const vision = visionDecision.value ?? (await resolveVision(exec.agent))
			return buildStatusValue({ vision, settings: { ...config, storageDir: state.draftDir } })
		}
	}))

	ctx.tools.register(defineTool({
		name: "pmr.markdown",
		description: MARKDOWN_DESCRIPTION,
		parameters: {
			markdown: {
				type: "string",
				required: true,
				description:
					"The final reply as markdown. Rendered as the turn's final answer card; keep it self-contained (this is all the card shows)."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					delivered: { type: "string", const: "markdown", required: true },
					bytes: { type: "number", required: true },
					version: { type: "number" }
				}
			},
			render: (_args, value) =>
				textBlock(
					JSON.stringify({
						delivered: value.delivered,
						bytes: value.bytes,
						version: value.version ?? null
					})
				),
			presentationMeta: (args, value) => ({
				pmr: {
					kind: "markdown",
					markdown: args.markdown,
					bytes: value.bytes,
					version: value.version ?? null
				}
			})
		},
		async execute(args, exec) {
			const session = exec.agent?.session ?? {}
			const state = stateFor(session)
			requireEducated(state, "pmr.markdown")
			if (typeof args.markdown !== "string" || args.markdown.trim().length === 0) {
				throw new Error("markdown must be a non-empty string")
			}
			const bytes = Buffer.byteLength(args.markdown, "utf8")
			if (bytes > config.maxMarkdownBytes) {
				throw new Error(
					`markdown is ${bytes} bytes, above the ${config.maxMarkdownBytes}-byte limit; shorten the reply or deliver it as an HTML card via pmr.render`
				)
			}
			const { version } = nextVersion(state, "markdown")
			exec.concludeTurn?.()
			return { delivered: "markdown", bytes, version }
		}
	}))

	ctx.tools.register(
		defineTool({
			name: "pmr.preview",
			description: PREVIEW_DESCRIPTION,
			parameters: {
				path: {
					type: "string",
					description: "Working HTML file in settings.storageDir, by filename or absolute path."
				},
				html: {
					type: "string",
					description: "Inline HTML fragment to preview (for PTC programs)."
				}
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						previewed: { type: "boolean", required: true },
						sha256: { type: "string", required: true },
						bytes: { type: "number", required: true },
						screenshot: { type: "string", description: "Light-theme PNG path; read it with read_image to inspect visually." },
						screenshotDark: { type: "string", description: "Dark-theme PNG path; read it too and fix contrast problems." },
						contentHeight: { type: "number", description: "Measured full content height in CSS pixels." },
						capturedHeight: { type: "number", description: "Height captured in the PNG screenshots in CSS pixels." },
						truncated: { type: "boolean", description: "True when contentHeight exceeded capturedHeight (bottom was not visually checked)." },
						consoleErrorCount: { type: "number", required: true },
						resourceFailureCount: { type: "number", required: true },
						diagnostics: { type: "json" }
					}
				},
				render: (_args, value) => textBlock(JSON.stringify(value)),
				presentationMeta: (_args, value) => ({
					pmr: {
						kind: "preview",
						sha256: value.sha256,
						bytes: value.bytes,
						screenshot: value.screenshot ?? null,
						screenshotDark: value.screenshotDark ?? null,
						consoleErrorCount: value.consoleErrorCount,
						resourceFailureCount: value.resourceFailureCount
					}
				})
			},
			async execute(args, exec) {
				const session = exec.agent?.session ?? {}
				const state = stateFor(session)
				requireEducated(state, "pmr.preview")
				const content = await readContent(args, state.draftDir, {
					maxInlineBytes: config.maxInlineBytes,
					maxFileBytes: config.maxFileBytes
				})
				const digest = sha256Hex(content.bytes)
				const result = await preview(content.text, exec.signal)
				if (result.ok !== true) {
					throw new Error(`preview render failed: ${result.error ?? "unknown"}`)
				}
				state.preview = { sha256: digest, callId: exec.callId }
				return {
					previewed: true,
					sha256: digest,
					bytes: content.bytes.byteLength,
					screenshot: typeof result.pngPath === "string" ? result.pngPath : undefined,
					screenshotDark: typeof result.darkPngPath === "string" ? result.darkPngPath : undefined,
					contentHeight: typeof result.contentHeight === "number" ? result.contentHeight : undefined,
					capturedHeight: typeof result.capturedHeight === "number" ? result.capturedHeight : undefined,
					truncated: typeof result.truncated === "boolean" ? result.truncated : undefined,
					consoleErrorCount: result.diagnostics?.consoleErrorCount ?? 0,
					resourceFailureCount: result.diagnostics?.resourceFailures?.length ?? 0,
					diagnostics: result.diagnostics ?? {}
				}
			}
		}),
		{ when: gated }
	)

	ctx.tools.register(
		defineTool({
			name: "pmr.render",
			description: RENDER_DESCRIPTION,
			parameters: {
				path: {
					type: "string",
					description:
						"Working HTML file in settings.storageDir, by filename or absolute path. Edit the same file for revisions."
				},
				html: {
					type: "string",
					description: "Inline HTML fragment (for PTC programs). Bounded by the inline byte limit; prefer path."
				},
				slot: {
					type: "string",
					description: "Card slot name. Reusing a slot appends a new version to its chain (default 'main')."
				},
				title: {
					type: "string",
					description: "Short card title shown above the rendered content."
				}
			},
			output: {
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						delivered: { type: "string", const: "render", required: true },
						slot: { type: "string", required: true },
						version: { type: "number", required: true },
						parentVersion: { oneOf: [{ type: "number" }, { type: "null" }] },
						sha256: { type: "string", required: true },
						bytes: { type: "number", required: true },
						title: { oneOf: [{ type: "string" }, { type: "null" }] },
						html: { type: "string", description: "Present for inline snapshots; absent when spilled." },
						storage: { type: "json", required: true }
					}
				},
				render: (_args, value) =>
					textBlock(
						JSON.stringify({
							delivered: value.delivered,
							slot: value.slot,
							version: value.version,
							parentVersion: value.parentVersion ?? null,
							bytes: value.bytes,
							sha256: value.sha256.slice(0, 16),
							storage: value.storage
						})
					),
				presentationMeta: (_args, value) => ({
					pmr: {
						kind: "render",
						slot: value.slot,
						version: value.version,
						parentVersion: value.parentVersion ?? null,
						sha256: value.sha256,
						bytes: value.bytes,
						title: value.title ?? null,
						html: typeof value.html === "string" ? value.html : undefined,
						storage: value.storage
					}
				})
			},
			async execute(args, exec) {
				const session = exec.agent?.session ?? {}
				const state = stateFor(session)
				requireEducated(state, "pmr.render")
				const slot = typeof args.slot === "string" && args.slot.trim().length > 0 ? args.slot.trim() : "main"
				const title = typeof args.title === "string" && args.title.trim().length > 0 ? args.title.trim() : null
				const content = await readContent(args, state.draftDir, {
					maxInlineBytes: config.maxInlineBytes,
					maxFileBytes: config.maxFileBytes
				})
				const digest = sha256Hex(content.bytes)
				requirePreviewMatch(state, digest)
				const { version, parentVersion } = nextVersion(state, slot)
				let storage = { kind: "inline" }
				if (content.oversized === true) {
					try {
						const store = ctx.get("spillStore")
						const owner = sessionKey(session)
						const ref = await store.saveText({
							owner: { sessionId: typeof owner === "string" ? owner : "pmr" },
							source: { kind: "tool", toolName: "pmr.render", callId: exec.callId, label: slot },
							suggestedName: `${slot}-v${version}.html`,
							content: content.text
						})
						storage = { kind: "spill", locator: ref.locator, retrievalHint: ref.retrievalHint ?? null }
					} catch {
						/* no backend or storage failure: keep the bounded inline snapshot */
					}
				}
				exec.concludeTurn?.()
				return {
					delivered: "render",
					slot,
					version,
					parentVersion,
					sha256: digest,
					bytes: content.bytes.byteLength,
					title,
					html: storage.kind === "inline" ? content.text : undefined,
					storage
				}
			}
		}),
		{ when: gated }
	)

	return { stateFor }
}
