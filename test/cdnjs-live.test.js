/** Opt-in: real cdnjs, real browser, no dependency mocks or permanent artifacts. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { registerPmrTools } from "../lib/tools.js"

const run = promisify(execFile)
const worker = fileURLToPath(new URL("../preview-worker/worker.mjs", import.meta.url))

test("both pinned presets render SVG in light and dark, and browser SRI rejects changed integrity", {
	skip: process.env.PMR_TEST_CDNJS_LIVE !== "1", timeout: 140_000
}, async t => {
	const base = await realpath(tmpdir())
	const dir = await mkdtemp(join(base, "pmr-cdnjs-live-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const session = { id: "cdnjs-live" }, exec = { agent: { session }, callId: "live", signal: t.signal }
	const definitions = new Map()
	let corrupt = false
	const ctx = { tools: { register: def => definitions.set(def.name, def) } }
	const call = (name, args) => definitions.get("pmr." + name).execute(args, exec)
	registerPmrTools({ ctx, config: { maxInlineBytes: 65536, maxFileBytes: 131072, cdnRecommended: [], storageRoot: dir },
		resolveVision: async () => true,
		runPreview: async (html, signal, options) => {
			if (corrupt) html = html.replace(/integrity="[^"]+"/, `integrity="sha512-${Buffer.alloc(64).toString("base64")}"`)
			const spec = { ...options, html, width: 736, height: 400, dpr: 1, pngPath: join(dir, "light.png"), darkPngPath: join(dir, "dark.png") }
			const { stdout } = await run(process.env.PMR_BUN || "bun", [worker, JSON.stringify(spec)], { signal, timeout: 60_000 })
			return JSON.parse(stdout.trim().split("\n").at(-1))
		}
	})
	await call("getStatus", {})
	const html = [
		'<div id="graph" style="height:120px;width:280px"></div>',
		'<script>if (!isSecureContext || self.origin !== "null") throw Error("Expected an isolated, trustworthy preview"); try { localStorage.getItem("probe"); throw Error("Unexpected storage access") } catch (error) { if (error.name !== "SecurityError") throw error }</script>',
		'<script>echarts.init(document.getElementById("graph"),null,{renderer:"svg"}).setOption({xAxis:{data:["x"]},yAxis:{},series:[{type:"bar",data:[1]}]});',
		'mermaid.initialize({startOnLoad:false}); mermaid.render("diagram", "flowchart LR; A-->B").then(({svg})=>{if(svg.includes("<svg") && document.querySelector("#graph svg")) console.log("both-presets-rendered");});</script>'
	].join("")
	const preview = await call("preview", { html, dependencies: ["echarts", "mermaid"] })
	assert.equal(preview.previewed, true, JSON.stringify(preview.diagnostics))
	assert.equal(preview.consoleErrorCount, 0, JSON.stringify(preview.diagnostics))
	assert.equal(preview.uncaughtErrorCount, 0, JSON.stringify(preview.diagnostics))
	assert.equal(preview.managedDependencyFailureCount, 0)
	for (const theme of ["light", "dark"]) {
		assert.equal(preview.diagnostics.managedDependencies.filter(d => d.theme === theme && d.status === "loaded").length, 2)
		assert.ok(preview.diagnostics.console.some(d => d.theme === theme && d.text.includes("both-presets-rendered")), JSON.stringify(preview.diagnostics))
	}
	const card = await call("render", { html })
	assert.equal(card.sha256, preview.sha256)
	corrupt = true
	const failed = await call("preview", { html, dependencies: ["echarts", "mermaid"] })
	assert.equal(failed.previewed, false)
	assert.ok(failed.managedDependencyFailureCount > 0)
	await assert.rejects(call("render", { html }), /preview/i)
})
