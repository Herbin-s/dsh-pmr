/**
 * dsh-pmr host half: the pmr tool family, the durable delivery projection,
 * and the authenticated client route serving turnTail cards.
 * @module dsh-pmr
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

import z from "@deepseek-ai/schemastery"

import { DEFAULT_MAX_DEPENDENCIES_PER_CARD } from "./card-deps.js"
import { DEFAULT_STORAGE_ROOT } from "./drafts.js"
import { registerPmrTools } from "./tools.js"
import { pmrProjectionDefinition } from "./projection.js"
import { applyPmrEvent, createTracker, initPmrState, latestForTurn } from "./tracker.js"
import { sessionKey } from "./state.js"

export const name = "pmr"

export const inject = ["tools", "llm", "connection"]

function defaultBunPath() {
	const root = process.env.BUN_INSTALL || join(homedir(), ".bun")
	const binary = join(root, "bin", process.platform === "win32" ? "bun.exe" : "bun")
	return isAbsolute(binary) && existsSync(binary) ? binary : "bun"
}

export const Config = z.object({
	/** Master switch; false unregisters tools and the route. */
	enabled: z.boolean().default(true),
	/** Route prefix serving card data to the browser half. */
	routePath: z.string().default("/api/plugins/pmr"),
	/** Absolute root for project-scoped working files, independent of the active profile. */
	storageRoot: z.string().default(DEFAULT_STORAGE_ROOT),
	/** Inline threshold in bytes: bigger snapshots go through the spill store when one is mounted. */
	maxInlineBytes: z.number().step(1).min(4096).default(524288),
	/** Hard cap on one render source (file or inline html) in bytes. */
	maxFileBytes: z.number().step(1).min(4096).default(2097152),
	/** Maximum managed JS/CSS assets selected by one card. Zero disables managed imports in previews. */
	maxDependenciesPerCard: z.number().step(1).min(0).max(12).default(DEFAULT_MAX_DEPENDENCIES_PER_CARD),
	/** Hard cap on one pmr.markdown delivery in bytes. */
	maxMarkdownBytes: z.number().step(1).min(1024).default(131072),
	/** Preview render width in CSS pixels (card baseline). */
	cardWidthPx: z.number().step(1).min(320).max(2048).default(736),
	/**
	 * Model id patterns that count as vision-capable regardless of catalog
	 * metadata (exact id, or *-suffix such as *-flash). Escape hatch so a
	 * provider's modality listing can never lock the render channel out.
	 */
	visionModelPatterns: z.array(z.string()).default([]),
	/** Recommended CDN hosts advertised in pmr.getStatus. */
	cdnRecommended: z.array(z.string()).default([
		"cdn.jsdelivr.net",
		"unpkg.com",
		"esm.sh",
		"cdnjs.cloudflare.com"
	]),
	/** Prefer the user installation even when the host PATH omits Bun. */
	bunPath: z.string().default(defaultBunPath()),
	/** Preview worker hard timeout in milliseconds. */
	previewTimeoutMs: z.number().step(1).min(2000).max(60000).default(15000),
	/** Preview viewport height in CSS pixels. */
	previewHeightPx: z.number().step(1).min(240).max(4096).default(900),
	/** Maximum full-page preview capture height in CSS pixels before reporting truncated. */
	previewMaxCaptureHeightPx: z.number().step(1).min(900).max(16384).default(4096),
	/** Preview device pixel ratio for the screenshot. */
	previewDpr: z.number().min(1).max(3).default(2)
})

/**
 * Routed-model image capability, fail-closed: unknown routes count as
 * text-only, mirroring read_image's "capability unknown = refuse" stance.
 */
function makeVisionResolver(ctx) {
	return async (agent) => {
		try {
			const header = agent?.session?.requestHeader?.()
			const provider = header?.config?.provider ?? agent?.options?.provider
			const model = header?.config?.model ?? agent?.options?.model
			if (typeof provider !== "string" || typeof model !== "string" || provider.length === 0 || model.length === 0) {
				return false
			}
			const info = await ctx.llm?.resolveModelInfo?.(provider, model)
			return Array.isArray(info?.inputModalities) && info.inputModalities.includes("image")
		} catch {
			return false
		}
	}
}

export function apply(ctx, config) {
	if (config.enabled === false) return

	registerPmrTools({ ctx, config, resolveVision: makeVisionResolver(ctx) })

	// Live feed: always on. Cheap, host-version-independent, and the only
	// source on hosts without the session-projection service.
	const tracker = createTracker()
	ctx.on("session/event", (session, event) => {
		const sessionId = sessionKey(session)
		if (sessionId !== null && event !== null && typeof event === "object") {
			tracker.onEvent(sessionId, event)
		}
	})
	ctx.on("session/disposed", (session) => {
		const sessionId = sessionKey(session)
		if (sessionId !== null) tracker.dispose(sessionId)
	})

	// Durable path (optional service): the projection framework drives the
	// same fold over committed events, checkpoints it per session, restores
	// cold/historical sessions from disk on open, and streams wire views to
	// useProjection("pmrFinal"). The live tracker stays as the fallback for
	// hosts without the projection service.
	let projectionHandle = null
	ctx.inject(["sessionProjections"], (scope) => {
		// register() owns its own scope.effect lifecycle and also resolves to the handle.
		const registration = scope.sessionProjections.register(pmrProjectionDefinition)
		void Promise.resolve(registration).then(
			(handle) => {
				projectionHandle = handle
			},
			(error) => {
				ctx.logger?.warn?.("[dsh-pmr] pmrFinal projection registration failed: %s", String(error?.message ?? error))
			}
		)
		scope.effect(
			() => () => {
				projectionHandle = null
			},
			"pmr: clear projection handle"
		)
	})

	/**
	 * Latest delivery for one turn across live and cold sessions:
	 * 1) live session via sessionProjections handle
	 * 2) live in-memory tracker fallback
	 * 3) cold/historical session via sessionQuery.observeSession
	 */
	const finalFor = async (sessionId, turn, signal) => {
		if (projectionHandle !== null) {
			try {
				const sessions = ctx.get?.("sessions") ?? ctx.sessions
				const session = sessions?.get?.(sessionId)
				if (session !== undefined) {
					const found = latestForTurn(projectionHandle.stateOf(session), turn)
					if (found !== null) return found
				}
			} catch {
				/* projection read failed: fall through */
			}
		}
		const live = tracker.finalFor(sessionId, turn)
		if (live !== null) return live

		const sessionQuery = ctx.get?.("sessionQuery") ?? ctx.sessionQuery
		if (typeof sessionQuery?.observeSession === "function") {
			let observation
			try {
				observation = await sessionQuery.observeSession(sessionId, { signal, projectionMode: "all" })
				const wireResults = observation?.projections?.values?.pmrFinal
				if (Array.isArray(wireResults)) {
					const found = latestForTurn({ results: wireResults }, turn)
					if (found !== null) return found
				}
				if (Array.isArray(observation?.events)) {
					let folded = initPmrState()
					for (const event of observation.events) folded = applyPmrEvent(folded, event)
					const found = latestForTurn(folded, turn)
					if (found !== null) return found
				}
			} catch {
				/* cold session unavailable or aborted */
			} finally {
				try {
					observation?.[Symbol.dispose]?.()
				} catch {
					/* ignore dispose errors */
				}
			}
		}
		return null
	}

	const readFinal = async (request) => {
		const url = new URL(request.url)
		const sessionId = url.searchParams.get("session")
		const turn = url.searchParams.get("turn")
		if (sessionId === null || turn === null) {
			return new Response("session and turn are required", { status: 400 })
		}
		const found = await finalFor(sessionId, turn, request.signal)
		if (found === null) {
			return Response.json({ found: false })
		}
		return Response.json({
			found: true,
			turn: found.turn,
			step: found.step,
			tool: found.tool,
			pmr: found.pmr
		})
	}

	const readContent = async (request) => {
		const url = new URL(request.url)
		const sessionId = url.searchParams.get("session")
		const turn = url.searchParams.get("turn")
		if (sessionId === null || turn === null) {
			return new Response("session and turn are required", { status: 400 })
		}
		const found = await finalFor(sessionId, turn, request.signal)
		const pmr = found?.pmr
		if (found === null || pmr?.kind !== "render") {
			return Response.json({ found: false })
		}
		if (typeof pmr.html === "string") {
			return Response.json({ found: true, html: pmr.html })
		}
		if (pmr.storage?.kind === "spill" && typeof pmr.storage.locator === "string") {
			try {
				const { readFile } = await import("node:fs/promises")
				const html = await readFile(pmr.storage.locator, "utf8")
				return Response.json({ found: true, html })
			} catch {
				return Response.json({
					found: false,
					reason: "spill-content-unavailable",
					retrievalHint: pmr.storage.retrievalHint ?? null
				})
			}
		}
		return Response.json({ found: false, reason: "no-inline-html" })
	}

	ctx.inject(["connection"], (scope) => {
		scope.effect(
			() =>
				scope.connection.fetch.register({
					path: `${config.routePath}/final`,
					methods: ["GET"],
					requestBody: "buffered",
					fetch: readFinal
				}),
			"pmr: final-answer card route"
		)
		scope.effect(
			() =>
				scope.connection.fetch.register({
					path: `${config.routePath}/content`,
					methods: ["GET"],
					requestBody: "buffered",
					fetch: readContent
				}),
			"pmr: spilled card content route"
		)
	})
}
