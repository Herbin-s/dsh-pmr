/**
 * pmrFinal projection unit tests: the definition's fold must reproduce the
 * tracker's delivery view from persisted-shape events (envelope {type, data})
 * and its state must validate against the declared zod schema, because the
 * framework persists exactly that state as the restart checkpoint.
 */
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { apply as applyPlugin } from "../lib/index.js"
import { pmrProjectionDefinition } from "../lib/projection.js"
import { applyPmrEvent, initPmrState, latestForTurn } from "../lib/tracker.js"

const { init, apply, stateSchema, wire } = pmrProjectionDefinition

test("definition shape matches the projection contract with wire view", () => {
	assert.equal(pmrProjectionDefinition.key, "pmrFinal")
	assert.equal(pmrProjectionDefinition.stateVersion, 2)
	assert.equal(typeof init, "function")
	assert.equal(typeof apply, "function")
	assert.equal(typeof stateSchema.safeParse, "function")
	assert.equal(wire.summary, false, "wire view stays out of sidebar summaries")
	assert.equal(typeof wire.view, "function")
	assert.equal(typeof wire.viewSchema.safeParse, "function")
	assert.equal(wire.viewSchema.safeParse(wire.view(init())).success, true)
})

test("fold replays a persisted native delivery and the state validates", () => {
	let state = init()
	state = apply(state, {
		type: "tool/call",
		seq: 10,
		data: { turn: 41, step: 3, callId: "call-1", name: "pmr.markdown", arguments: "{}" }
	})
	state = apply(state, {
		type: "tool/result",
		seq: 11,
		data: {
			turn: 41,
			step: 3,
			message: { role: "tool", toolCallId: "call-1" },
			meta: { pmr: { kind: "markdown", markdown: "final answer", bytes: 12, version: 1 } }
		}
	})
	const found = latestForTurn(state, 41)
	assert.notEqual(found, null)
	assert.equal(found.tool, "pmr.markdown")
	assert.equal(found.pmr.markdown, "final answer")
	assert.equal(stateSchema.safeParse(state).success, true)
})

test("fold replays a persisted PTC dispatch with the root turn", () => {
	const historicalHtml = '<script src="https://example.org/legacy-widget.js"></script>'
	let state = init()
	state = apply(state, {
		type: "tool/call",
		seq: 30,
		data: { turn: 42, step: 1, callId: "root-1", name: "run_code", arguments: "{}" }
	})
	state = apply(state, {
		type: "tool/ptc-dispatch",
		seq: 31,
		data: {
			rootCallId: "root-1",
			parentCallId: "root-1",
			subCallId: "root-1:ptc:1",
			name: "pmr.render",
			arguments: {},
			isError: false,
			content: [],
			meta: { pmr: { kind: "render", slot: "main", version: 1, parentVersion: null, sha256: "ab", bytes: Buffer.byteLength(historicalHtml), html: historicalHtml, title: null, storage: { kind: "inline" } } }
		}
	})
	const found = latestForTurn(state, 42)
	assert.notEqual(found, null)
	assert.equal(found.tool, "pmr.render")
	assert.equal(found.pmr.slot, "main")
	assert.equal(found.pmr.html, historicalHtml, "replay preserves the original snapshot, not a revalidated draft")
	assert.equal(stateSchema.safeParse(state).success, true)
})

test("uninteresting events keep the state reference (drive identity gate)", () => {
	const state = init()
	const same = apply(state, { type: "user/message", seq: 1, data: { content: [] } })
	assert.equal(Object.is(same, state), true)
	const errored = apply(state, {
		type: "tool/result",
		data: { turn: 1, step: 1, message: { toolCallId: "x", isError: true }, meta: { pmr: { kind: "markdown" } } }
	})
	assert.equal(Object.is(errored, state), true)
})

test("result cap keeps persisted state bounded", () => {
	let state = init()
	for (let index = 0; index < 80; index += 1) {
		state = applyPmrEvent(state, {
			type: "tool/call",
			data: { turn: index, step: 1, callId: "c" + index, name: "pmr.markdown", arguments: "{}" }
		})
		state = applyPmrEvent(state, {
			type: "tool/result",
			data: { turn: index, step: 1, message: { toolCallId: "c" + index }, meta: { pmr: { kind: "markdown", markdown: "x", bytes: 1 } } }
		})
	}
	assert.equal(state.results.length, 64)
	assert.equal(latestForTurn(state, 0), null, "oldest deliveries fall out of the window")
	assert.notEqual(latestForTurn(state, 79), null)
	assert.equal(stateSchema.safeParse(state).success, true)
})

test("pmr.preview events do not pollute results or mask final deliveries", () => {
	let state = init()
	state = apply(state, {
		type: "tool/call",
		seq: 1,
		data: { turn: 9, step: 1, callId: "md-1", name: "pmr.markdown", arguments: "{}" }
	})
	state = apply(state, {
		type: "tool/result",
		seq: 2,
		data: {
			turn: 9,
			step: 1,
			message: { role: "tool", toolCallId: "md-1" },
			meta: { pmr: { kind: "markdown", markdown: "delivered", bytes: 9, version: 1 } }
		}
	})
	const beforePreview = state
	state = apply(state, {
		type: "tool/call",
		seq: 3,
		data: { turn: 9, step: 2, callId: "pv-1", name: "pmr.preview", arguments: "{}" }
	})
	const afterPreviewCall = state
	state = apply(state, {
		type: "tool/result",
		seq: 4,
		data: {
			turn: 9,
			step: 2,
			message: { role: "tool", toolCallId: "pv-1" },
			meta: { pmr: { kind: "preview", sha256: "ab", bytes: 10 } }
		}
	})
	assert.equal(Object.is(state, afterPreviewCall), true, "preview result keeps state reference")
	assert.equal(state.results.length, beforePreview.results.length, "preview does not consume RESULT_LIMIT")
	assert.equal(latestForTurn(state, 9).pmr.markdown, "delivered")

	// Legacy checkpoints that already contain a preview entry still resolve the real delivery.
	const legacyState = {
		calls: state.calls,
		results: [
			...state.results,
			{ turn: 9, step: 3, callId: "pv-legacy", tool: "pmr.preview", pmr: { kind: "preview", sha256: "cd" } }
		]
	}
	assert.equal(latestForTurn(legacyState, 9).pmr.markdown, "delivered")
})

test("host /final and /content routes resolve cold historical sessions via sessionQuery", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pmr-cold-"))
	const spillPath = join(dir, "spilled.html")
	await writeFile(spillPath, "<p>cold spilled html</p>", "utf8")

	const routes = new Map()
	let registeredDef = null
	let disposedObservations = 0

	const services = {
		sessions: { get: () => undefined },
		sessionProjections: {
			register(def) {
				registeredDef = def
				return Promise.resolve({ stateOf: () => initPmrState(), dispose: async () => {} })
			}
		},
		sessionQuery: {
			async observeSession(sessionId, options) {
				assert.equal(sessionId, "cold-session-1")
				assert.equal(options.projectionMode, "all")
				return {
					projections: {
						values: {
							pmrFinal: [
								{ turn: 41, step: 3, callId: "c1", tool: "pmr.markdown", pmr: { kind: "markdown", markdown: "cold md", bytes: 7, version: 1 } },
								{ turn: 42, step: 1, callId: "c2", tool: "pmr.render", pmr: { kind: "render", slot: "main", version: 1, storage: { kind: "spill", locator: spillPath } } }
							]
						}
					},
					[Symbol.dispose]() {
						disposedObservations += 1
					}
				}
			}
		}
	}

	const ctx = {
		tools: { register() {} },
		llm: {},
		on() {},
		get: (key) => services[key],
		inject(deps, cb) {
			const scope = {
				effect: (fn) => fn(),
				connection: {
					fetch: {
						register(spec) {
							routes.set(spec.path, spec.fetch)
							return () => {}
						}
					}
				}
			}
			for (const dep of deps) {
				if (dep in services) scope[dep] = services[dep]
			}
			cb(scope)
		}
	}

	applyPlugin(ctx, {
		enabled: true,
		routePath: "/api/plugins/pmr",
		maxInlineBytes: 524288,
		maxFileBytes: 2097152,
		maxMarkdownBytes: 131072,
		cardWidthPx: 736,
		visionModelPatterns: [],
		cdnRecommended: [],
		bunPath: "bun",
		previewTimeoutMs: 15000,
		previewHeightPx: 900,
		previewDpr: 2
	})

	assert.equal(registeredDef, pmrProjectionDefinition, "registers pmrProjectionDefinition on scope.sessionProjections")

	const finalRes = await routes.get("/api/plugins/pmr/final")(new Request("http://local/api/plugins/pmr/final?session=cold-session-1&turn=41"))
	const finalJson = await finalRes.json()
	assert.equal(finalJson.found, true)
	assert.equal(finalJson.pmr.markdown, "cold md")

	const contentRes = await routes.get("/api/plugins/pmr/content")(new Request("http://local/api/plugins/pmr/content?session=cold-session-1&turn=42"))
	const contentJson = await contentRes.json()
	assert.equal(contentJson.found, true)
	assert.equal(contentJson.html, "<p>cold spilled html</p>")
	assert.equal(disposedObservations, 2, "always disposes sessionQuery observations")
})
