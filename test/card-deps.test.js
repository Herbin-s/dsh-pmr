import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { PRESETS } from "../lib/cdnjs.js"
import { createPreviewRunner, registerPmrTools } from "../lib/tools.js"
import { sha256Hex } from "../lib/state.js"

const echarts = PRESETS.find(({ id }) => id === "echarts")
const mermaid = PRESETS.find(({ id }) => id === "mermaid")
const chartAlias = { ...echarts, id: "cdnjs:chart-alias" }
const style = {
	id: "cdnjs:style",
	name: "card-style",
	version: "1.0.0",
	file: "main.css",
	type: "style",
	url: "https://cdnjs.cloudflare.com/ajax/libs/card-style/1.0.0/main.css",
	integrity: "sha512-fixture"
}
const html = "<p>图表</p>"
const verified = { ok: true, diagnostics: { managedDependencyFailureCount: 0 } }

function setup({ limits = {}, runner = () => verified, spillStore } = {}) {
	const tools = new Map()
	const previewCalls = []
	const { stateFor } = registerPmrTools({
		ctx: { tools: { register: (def) => tools.set(def.name, def) }, get: () => spillStore },
		config: { maxFileBytes: 65536, maxInlineBytes: 65536, cardWidthPx: 736, cdnRecommended: [], ...limits },
		resolveVision: async () => true,
		runPreview: async (text, _signal, options) => {
			previewCalls.push({ text, ...options })
			return runner()
		}
	})
	const session = (id = "one") => {
		const live = { id, header: { cwd: process.cwd() } }
		const call = (tool, args) => tools.get(`pmr.${tool}`).execute(args, { agent: { session: live }, callId: "test" })
		const state = stateFor(live)
		return {
			state,
			status: () => call("getStatus", {}),
			preview: (args) => call("preview", args),
			render: (args) => call("render", args),
			importFixture: (asset) => state.imports.set(asset.id, asset)
		}
	}
	return { session, previewCalls, tools }
}

test("session imports are private and neither imports nor presets load by default", async () => {
	const t = setup({ runner: () => ({ ok: true }) })
	const first = t.session()
	const resumed = t.session()
	first.importFixture(style)
	const status = await first.status()
	assert.deepEqual(status.dependencies, { presets: PRESETS, imports: [style], maxPerCard: 5, lastPreview: null })
	assert.deepEqual((await resumed.status()).dependencies.imports, [])
	await assert.rejects(resumed.preview({ html, dependencies: [style.id] }), /unknown PMR dependency/)
	assert.equal(t.previewCalls.length, 0)
	const preview = await first.preview({ html })
	assert.equal(preview.sha256, sha256Hex(html))
	assert.equal(t.previewCalls[0].text, html)
	assert.equal(t.previewCalls[0].managedDependencyUrls, undefined)
	assert.deepEqual((await first.status()).dependencies.lastPreview, [])
	assert.equal((await first.render({ html, dependencies: [] })).html, html)
	await assert.rejects(resumed.render({ html }), /no successful pmr.preview/)
})

test("preview and render bind ordered, deduplicated SRI tags independently of session imports", async () => {
	const t = setup({ limits: { maxDependenciesPerCard: 2 } })
	const s = t.session()
	await s.status()
	s.importFixture(style)
	s.importFixture(chartAlias)
	const preview = await s.preview({ html, dependencies: [style.id, chartAlias.id, echarts.id, style.id] })
	const canonical = [
		`<link rel="stylesheet" href="${style.url}" integrity="${style.integrity}" crossorigin="anonymous" data-pmr-dependency="${style.id}">`,
		`<script src="${echarts.url}" integrity="${echarts.integrity}" crossorigin="anonymous" data-pmr-dependency="echarts"></script>`,
		html
	].join("\n")
	assert.deepEqual(t.previewCalls, [{ text: canonical, draftOffset: canonical.length - html.length, managedDependencyUrls: [style.url, echarts.url] }])
	assert.equal(preview.sha256, sha256Hex(canonical))
	assert.equal(preview.bytes, Buffer.byteLength(canonical))
	assert.deepEqual((await s.status()).dependencies.lastPreview, [style.id, echarts.id])
	await assert.rejects(s.render({ html, dependencies: [echarts.id, style.id] }), /content changed since preview/)
	await assert.rejects(s.render({ html, dependencies: [] }), /content changed since preview/)
	// Host-generated tags pasted back into a draft are still authored dependencies.
	await assert.rejects(s.render({ html: canonical, dependencies: [] }), /echarts.min.js/)
	await assert.rejects(s.render({ html: html + "!" }), /content changed since preview/)

	const explicit = await s.render({ html, dependencies: [style.id, echarts.id] })
	s.state.imports.clear()
	const reused = await s.render({ html })
	assert.equal(reused.html, canonical)
	assert.equal(reused.sha256, explicit.sha256)
	const meta = t.tools.get("pmr.render").output.presentationMeta({ html }, reused)
	assert.equal(meta.pmr.html, canonical)
})

test("file edits fail together before preview or delivery; correcting the same draft works", async (t) => {
	const testTools = setup()
	const s = testTools.session()
	await s.status()
	const dir = await mkdtemp(join(tmpdir(), "pmr-authored-check-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	s.state.draftDir = dir
	const draft = join(dir, "card.html")
	const args = { path: "card.html", dependencies: [echarts.id] }
	const invalid = `<script src="${echarts.url}"></script>\n<style>@import "extra.css";</style>`
	const both = (err) => /echarts/.test(err.message) && /extra\.css/.test(err.message)
	await writeFile(draft, invalid)
	await assert.rejects(s.preview(args), both)
	assert.equal(testTools.previewCalls.length, 0)
	assert.equal(s.state.preview, null)
	await writeFile(draft, html)
	const preview = await s.preview(args)
	assert.equal(preview.previewed, true)
	assert.equal(testTools.previewCalls.length, 1)
	await writeFile(draft, invalid)
	await assert.rejects(s.render({ path: args.path }), both)
	assert.equal(s.state.slots.size, 0)
	await writeFile(draft, html)
	assert.equal((await s.render({ path: args.path })).sha256, preview.sha256)
})

test("both tools enforce the managed asset cap and reject version conflicts before use", async () => {
	const t = setup()
	const s = t.session()
	await s.status()
	const ids = [echarts.id, mermaid.id]
	for (const file of ["a.css", "b.css", "c.css", "d.css"]) {
		const asset = { ...style, file, id: `cdnjs:${file}`, url: style.url.replace(style.file, file) }
		s.importFixture(asset)
		ids.push(asset.id)
	}
	const six = { html, dependencies: ids }
	await assert.rejects(s.preview(six), /at most 5 managed dependencies/)
	await assert.rejects(s.render(six), /at most 5 managed dependencies/)

	const differentVersion = { ...echarts, id: "cdnjs:old-chart", version: "0.0.1", url: echarts.url.replace(echarts.version, "0.0.1") }
	s.importFixture(differentVersion)
	const conflict = { html, dependencies: [echarts.id, differentVersion.id] }
	await assert.rejects(s.preview(conflict), /conflicting managed dependency versions/)
	await assert.rejects(s.render(conflict), /conflicting managed dependency versions/)
	assert.equal(t.previewCalls.length, 0)

	const five = { html, dependencies: ids.slice(0, 5) }
	const preview = await s.preview(five)
	assert.equal(preview.previewed, true)
	assert.equal((await s.render(five)).sha256, preview.sha256)

	const disabled = setup({ limits: { maxDependenciesPerCard: 0 } })
	const off = disabled.session()
	assert.equal((await off.status()).dependencies.maxPerCard, 0)
	await assert.rejects(off.preview({ html, dependencies: [echarts.id] }), /at most 0 managed dependencies/)
	await assert.rejects(off.render({ html, dependencies: [echarts.id] }), /at most 0 managed dependencies/)
	assert.equal(disabled.previewCalls.length, 0)
})

test("post-injection size controls spills and rejects over the hard cap", async () => {
	let saved
	const t = setup({
		limits: { maxInlineBytes: Buffer.byteLength(html) },
		spillStore: { saveText: async ({ content }) => { saved = content; return { locator: "/spill/card.html" } } }
	})
	const s = t.session()
	await s.status()
	const args = { html, dependencies: [echarts.id] }
	await s.preview(args)
	const rendered = await s.render({ html })
	assert.equal(rendered.storage.kind, "spill")
	assert.equal(rendered.html, undefined)
	assert.equal(saved, t.previewCalls[0].text)
	assert.equal(rendered.sha256, sha256Hex(saved))
	assert.equal(rendered.bytes, Buffer.byteLength(saved))
	const hardCap = setup({ limits: { maxFileBytes: rendered.bytes - 1 } })
	const restricted = hardCap.session()
	await restricted.status()
	await assert.rejects(restricted.preview(args), /HTML with managed dependencies .* hard limit/)
	await assert.rejects(restricted.render(args), /HTML with managed dependencies .* hard limit/)
	assert.equal(hardCap.previewCalls.length, 0)
})

test("managed load failure or absent confirmation cannot authorize render", async () => {
	let result = verified
	const t = setup({ runner: () => result })
	const s = t.session()
	await s.status()
	const args = { html, dependencies: [mermaid.id] }
	assert.equal((await s.preview(args)).previewed, true)
	result = { ok: true, diagnostics: { managedDependencyFailureCount: 1 } }
	const failed = await s.preview(args)
	assert.equal(failed.previewed, false)
	assert.equal(failed.managedDependencyFailureCount, 1)
	assert.equal((await s.status()).dependencies.lastPreview, null)
	await assert.rejects(s.render({ html }), /no successful pmr.preview/)
	await assert.rejects(s.render(args), /no successful pmr.preview/)
	result = { ok: true, diagnostics: {} }
	await assert.rejects(s.preview(args), /did not confirm managed dependency loads/)
	await assert.rejects(s.render(args), /no successful pmr.preview/)
})

test("the production preview runner streams large HTML and preserves early worker errors", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pmr-preview-stream-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const receiver = join(dir, "receiver")
	const failing = join(dir, "failing")
	await writeFile(receiver, [
		`#!${process.execPath}`,
		"let payload = '';",
		"process.stdin.setEncoding('utf8');",
		"process.stdin.on('data', (chunk) => payload += chunk);",
		"process.stdin.on('end', () => {",
		"  const { html, managedDependencyUrls } = JSON.parse(payload);",
		"  console.log(JSON.stringify({ ok: true, bytes: Buffer.byteLength(html), managedDependencyUrls }));",
		"});",
		""
	].join("\n"), { mode: 0o755 })
	await writeFile(failing, [
		`#!${process.execPath}`,
		"console.log(JSON.stringify({ ok: false, error: 'worker exited early' }));",
		"process.exitCode = 1;",
		""
	].join("\n"), { mode: 0o755 })
	const largeHtml = html.repeat(100000)
	const managedDependencyUrls = [echarts.url]
	const runner = (bunPath) => createPreviewRunner({ bunPath, previewTimeoutMs: 5000 })
	const result = await runner(receiver)(largeHtml, undefined, { managedDependencyUrls })
	assert.equal(result.bytes, Buffer.byteLength(largeHtml))
	assert.deepEqual(result.managedDependencyUrls, managedDependencyUrls)
	await assert.rejects(runner(failing)(largeHtml), /worker exited early/)
})
