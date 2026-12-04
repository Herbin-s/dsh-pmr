import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { locationMapper, runtimeErrors } from "../preview-worker/runtime-errors.mjs"

test("locations distinguish draft, generated wrapper and external files", () => {
	const url = "http://localhost/", doc = "prefix\r\nabc<script>\rthrow 1</script>suffix"
	const locate = locationMapper(doc, doc.indexOf("<script>"), doc.indexOf("suffix"), url)
	const at = (lineNumber, columnNumber, source = url) => locate({ lineNumber, columnNumber, url: source })
	assert.deepEqual(at(1, 3), { source: "draft", line: 1, column: 1 })
	assert.deepEqual(at(2, 0), { source: "draft", line: 2, column: 1 })
	assert.equal(at(1, 2).source, "preview-document")
	assert.equal(at(2, 16).source, "preview-document")
	assert.deepEqual(at(2, 0, "https://example.org/lib.js"), { source: "https://example.org/lib.js", line: 3, column: 1 })
})

test("diagnostic samples are bounded independently of the exception count", () => {
	const pass = runtimeErrors("light", () => ({ source: "draft" }))
	for (let i = 0; i < 24; i++) pass.thrown({ exceptionId: i, text: "Uncaught (in promise)", exception: { type: "string", value: String(i) } })
	pass.revoked(0); pass.revoked(23)
	const { count, errors } = pass.report()
	assert.equal(count, 22); assert.equal(errors.length, 19); assert.equal(errors[0].message, "1")
})

test("Chromium reports draft errors separately from console, and corrected HTML clears them", {
	skip: process.env.PMR_TEST_BROWSER !== "1", timeout: 60_000
}, async t => {
	const dir = await mkdtemp(join(tmpdir(), "pmr-runtime-errors-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	const run = promisify(execFile), worker = fileURLToPath(new URL("../preview-worker/worker.mjs", import.meta.url))
	async function preview(draft, prefix) {
		const spec = { html: prefix + draft, draftOffset: prefix.length, pngPath: join(dir,"light.png"), darkPngPath: join(dir,"dark.png") }
		const { stdout } = await run(process.env.PMR_BUN || "bun", [worker, JSON.stringify(spec)], { timeout: 25_000, signal: t.signal })
		return JSON.parse(stdout.trim().split("\n").at(-1)).diagnostics
	}
	const draft = [
		'<script>throw new Error("sync-probe")</script>',
		'<script>Promise.reject("bare-rejection")</script>',
		'<script>const broken = ;</script>',
		'<script>setTimeout(()=>{throw new Error("timer-probe")},5)</script>',
		'<script>console.error("explicit"); const late=Promise.reject("later-handled"); setTimeout(()=>late.catch(()=>{}),30)</script>',
		'<script>Promise.reject("handled").catch(()=>{}); try { throw Error() } catch {};</script>'
	].join("\r\n")
	const diagnostics = await preview(draft, "<style></style>\n")
	assert.equal(diagnostics.uncaughtErrorCount, 8, JSON.stringify(diagnostics))
	assert.equal(diagnostics.consoleErrorCount, 1)
	for (const theme of ["light", "dark"]) {
		const errors = diagnostics.uncaughtErrors.filter(e => e.theme === theme).sort((a,b) => a.line - b.line)
		assert.deepEqual(errors.map(e => [e.kind, e.source, e.line]), [["exception","draft",1],["unhandledrejection","draft",2],["exception","draft",3],["exception","draft",4]])
		assert.match(errors[0].message,/sync-probe/); assert.equal(errors[1].message,"bare-rejection"); assert.match(errors[2].message,/SyntaxError/); assert.match(errors[3].message,/timer-probe/)
		assert.ok(errors[0].column > 0); assert.equal(errors[3].stack[0].line,4)
	}
	const fixed = await preview("<p>fixed</p>", "")
	assert.equal(fixed.uncaughtErrorCount, 0); assert.deepEqual(fixed.uncaughtErrors, [])
})
