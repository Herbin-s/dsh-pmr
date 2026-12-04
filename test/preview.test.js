/**
 * pmr.preview unit tests with a stubbed worker runner: hash registration,
 * gate order, failure propagation, and preview->render binding flow.
 */

import assert from "node:assert/strict"
import { test } from "node:test"

import { registerPmrTools } from "../lib/tools.js"
import { sha256Hex } from "../lib/state.js"

const setup = (runner) => {
	const registered = []
	const ctx = {
		tools: { register: (def, options) => registered.push({ def, options }) },
		llm: {}
	}
	const config = {
		maxInlineBytes: 65536,
		maxFileBytes: 65536,
		maxMarkdownBytes: 131072,
		cardWidthPx: 736,
		cdnRecommended: [],
		bunPath: "bun",
		previewTimeoutMs: 15000,
		previewHeightPx: 900,
		previewDpr: 2
	}
	const handles = registerPmrTools({
		ctx,
		config,
		resolveVision: async () => true,
		runPreview: runner
	})
	const byName = Object.fromEntries(registered.map((r) => [r.def.name, r.def]))
	const session = { id: "s-preview", header: { cwd: process.cwd() } }
	const exec = () => {
		const bag = { agent: { session }, concludeTurnCalls: 0 }
		return {
			callId: "call-preview-x",
			agent: bag.agent,
			signal: new AbortController().signal,
			concludeTurn() { bag.concludeTurnCalls += 1 },
			bag
		}
	}
	return { registered, byName, session, exec, state: handles.stateFor(session) }
}

const okRunner = async (html) => ({
	ok: true,
	pngPath: "/tmp/pmr-previews/stub.png",
	darkPngPath: "/tmp/pmr-previews/stub.dark.png",
	pngBytes: 1000,
	contentHeight: 320,
	capturedHeight: 320,
	truncated: false,
	diagnostics: { console: [], consoleErrorCount: 0, resourceFailures: [] }
})

test("preview registers the hash and returns diagnostics", async () => {
	const t = setup(okRunner)
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const html = "<p>preview me</p>"
	const e = t.exec()
	const value = await t.byName["pmr.preview"].execute({ html }, e)
	assert.equal(value.previewed, true)
	assert.equal(value.sha256, sha256Hex(html))
	assert.equal(value.screenshot, "/tmp/pmr-previews/stub.png")
	assert.equal(value.screenshotDark, "/tmp/pmr-previews/stub.dark.png")
	assert.equal(value.consoleErrorCount, 0)
	assert.deepEqual(t.state.preview, { sha256: sha256Hex(html), callId: "call-preview-x" })
	assert.equal(e.bag.concludeTurnCalls, 0, "preview never concludes the turn")
})

test("preview refuses before education", async () => {
	const t = setup(okRunner)
	await assert.rejects(() => t.byName["pmr.preview"].execute({ html: "<p/>" }, t.exec()), /pmr.getStatus/)
})

test("runtime diagnostics reach the agent without changing the delivery gate", async () => {
	const issue = { kind: "exception", theme: "dark", message: "ReferenceError: chart is not defined", source: "draft", line: 2, column: 3 }
	const t = setup(async () => ({ ok: true, diagnostics: { uncaughtErrorCount: 1, uncaughtErrors: [issue] } }))
	const exec = t.exec(), args = { html: "<p>chart</p>" }
	await t.byName["pmr.getStatus"].execute({}, exec)
	const preview = t.byName["pmr.preview"], value = await preview.execute(args, exec)
	assert.equal(value.uncaughtErrorCount, 1)
	assert.deepEqual(value.diagnostics.uncaughtErrors, [issue])
	assert.equal(value.consoleErrorCount, 0)
	assert.equal(value.previewed, true)
	assert.equal((await t.byName["pmr.render"].execute(args, t.exec())).sha256, value.sha256)
})

test("preview failure propagates without registering a hash", async () => {
	const t = setup(async () => ({ ok: false, error: "worker exploded" }))
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	await assert.rejects(() => t.byName["pmr.preview"].execute({ html: "<p/>" }, t.exec()), /worker exploded/)
	assert.equal(t.state.preview, null)
})

test("preview then render with unchanged content succeeds; edited content refuses", async () => {
	const t = setup(okRunner)
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const html = "<p>v1</p>"
	await t.byName["pmr.preview"].execute({ html }, t.exec())
	const value = await t.byName["pmr.render"].execute({ html }, t.exec())
	assert.equal(value.version, 1)
	await assert.rejects(
		() => t.byName["pmr.render"].execute({ html: "<p>v2</p>" }, t.exec()),
		/content changed since preview/
	)
	await t.byName["pmr.preview"].execute({ html: "<p>v2</p>" }, t.exec())
	const v2 = await t.byName["pmr.render"].execute({ html: "<p>v2</p>" }, t.exec())
	assert.equal(v2.version, 2)
	assert.equal(v2.parentVersion, 1)
})

test("preview registration is vision-gated", () => {
	const t = setup(okRunner)
	const preview = t.registered.find((r) => r.def.name === "pmr.preview")
	assert.equal(typeof preview.options?.when, "function")
})

test("getStatus reports the when-gate decision, not a divergent execute-time resolution", async () => {
	// modelSelection is text-only (when gate -> false), while the execute-time
	// resolver would claim vision; the registration decision must win.
	const registered = []
	const ctx = {
		tools: { register: (def, options) => registered.push({ def, options }) },
		llm: { resolveModelInfo: async () => ({ inputModalities: ["text"] }) }
	}
	const handles = registerPmrTools({
		ctx,
		config: { maxInlineBytes: 65536, maxFileBytes: 65536, maxMarkdownBytes: 131072, cardWidthPx: 736, cdnRecommended: [] },
		resolveVision: async () => true
	})
	const byName = Object.fromEntries(registered.map((r) => [r.def.name, r.def]))
	const gate = registered.find((r) => r.def.name === "pmr.preview").options.when
	assert.equal(await gate({ modelSelection: { provider: "p", model: "m" } }), false)
	const session = { id: "s-consistency", header: { cwd: process.cwd() } }
	await byName["pmr.getStatus"].execute({}, { agent: { session }, concludeTurn() {} })
	const status = await byName["pmr.getStatus"].execute({}, { agent: { session }, concludeTurn() {} })
	assert.equal(status.capabilities.vision, false)
	assert.equal(status.capabilities.renderAvailable, false)
	assert.equal(status.protocol.finalAnswer.includes("text-only"), true)
})

test("visionModelPatterns force the gate on despite text-only catalog metadata", async () => {
	const registered = []
	const ctx = {
		tools: { register: (def, options) => registered.push({ def, options }) },
		llm: { resolveModelInfo: async () => ({ inputModalities: ["text"] }) }
	}
	registerPmrTools({
		ctx,
		config: { maxInlineBytes: 65536, maxFileBytes: 65536, maxMarkdownBytes: 131072, cardWidthPx: 736, cdnRecommended: [], visionModelPatterns: ["*-flash"] },
		resolveVision: async () => false,
		runPreview: async () => ({ ok: true, diagnostics: {} })
	})
	const gate = registered.find((r) => r.def.name === "pmr.preview").options.when
	assert.equal(await gate({ modelSelection: { provider: "zai-api", model: "glm-5.3-flash" } }), true)
	assert.equal(await gate({ modelSelection: { provider: "zai-api", model: "glm-5.3" } }), false)
})

test("gate survives missing activation context and falls back to agent options", async () => {
	const registered = []
	const ctx = {
		tools: { register: (def, options) => registered.push({ def, options }) },
		llm: { resolveModelInfo: async () => ({ inputModalities: ["text", "image"] }) }
	}
	registerPmrTools({
		ctx,
		config: { maxInlineBytes: 65536, maxFileBytes: 65536, maxMarkdownBytes: 131072, cardWidthPx: 736, cdnRecommended: [], visionModelPatterns: [] },
		resolveVision: async () => false
	})
	const gate = registered.find((r) => r.def.name === "pmr.preview").options.when
	assert.equal(await gate(undefined), false)
	assert.equal(
		await gate({ agent: { options: { provider: "zai-api", model: "glm-5.3-flash" } } }),
		true
	)
})

test("preview meta projects compactly without html", async () => {
	const t = setup(okRunner)
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const value = await t.byName["pmr.preview"].execute({ html: "<p>z</p>" }, t.exec())
	const meta = t.byName["pmr.preview"].output.presentationMeta({ html: "<p>z</p>" }, value)
	assert.equal(meta.pmr.kind, "preview")
	assert.equal("html" in meta.pmr, false)
	assert.equal(meta.pmr.screenshot, "/tmp/pmr-previews/stub.png")
	assert.equal(meta.pmr.screenshotDark, "/tmp/pmr-previews/stub.dark.png")
})

test("preview output schema validates the two-screenshot value", async () => {
	const t = setup(okRunner)
	await t.byName["pmr.getStatus"].execute({}, t.exec())
	const value = await t.byName["pmr.preview"].execute({ html: "<p>two-theme</p>" }, t.exec())
	const { validateJsonSchemaValue } = await import("@deepseek-ai/dsh-tools")
	const schema = t.byName["pmr.preview"].output.schema
	assert.deepEqual(validateJsonSchemaValue(schema, value, "value"), [])
	assert.equal(value.contentHeight, 320)
	assert.equal(value.capturedHeight, 320)
	assert.equal(value.truncated, false)
})

test("getStatus declares explicit runtime capabilities and sandbox boundaries", async () => {
	const t = setup(okRunner)
	const status = await t.byName["pmr.getStatus"].execute({}, t.exec())
	assert.equal(status.capabilities.javascript, true)
	assert.equal(status.capabilities.externalCdn, true)
	assert.equal(status.capabilities.networkFetch, false)
	assert.equal(status.capabilities.localAssets, false)
	assert.equal(status.capabilities.persistentStorage, false)
	assert.equal(status.capabilities.formsAndNavigation, false)
	assert.equal(status.capabilities.agentBridge, false)
	assert.equal(typeof status.runtime.sandbox, "string")
	assert.ok(status.runtime.supported.some((line) => line.includes("<script>")))
	assert.ok(status.runtime.supported.some((line) => line.includes("getComputedStyle")))
	assert.ok(status.runtime.boundaries.some((line) => line.includes("connect-src 'none'")))
	assert.ok(status.runtime.boundaries.some((line) => line.includes("localStorage")))
	assert.ok(status.runtime.preview.includes("truncated"))
	assert.equal(status.settings.previewMaxCaptureHeightPx, 4096)
})
