import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { importCdnjs, PRESETS, searchCdnjs } from "../lib/cdnjs.js"

const sign = (algorithm, text) => `${algorithm}-${createHash(algorithm).update(text).digest("base64")}`
const scriptSRI = sign("sha512", "window.example = true;")
const styleSRI = sign("sha384", "main { color: blue; }")
const pin = { name: "Chart.js", version: "1.2.3" }
const js = "dist/chart.min.js"
const css = "styles/main.css"
const release = (overrides = {}) => ({ ...pin, files: [js, css], sri: { [js]: scriptSRI, [css]: styleSRI }, ...overrides })
const newline = String.fromCharCode(10)
const tab = String.fromCharCode(9)
const nul = String.fromCharCode(0)
const backslash = String.fromCharCode(92)
const bidi = String.fromCharCode(0x202e)

function intercept(t, handler) {
	return t.mock.method(globalThis, "fetch", (input, options) => {
		const url = new URL(input)
		assert.equal(url.origin, "https://api.cdnjs.com")
		assert.equal(url.username, "")
		assert.equal(url.password, "")
		assert.equal(options.redirect, "error")
		assert.equal(options.credentials, "omit")
		assert.equal(options.headers.Accept, "application/json")
		assert.ok(options.signal instanceof AbortSignal)
		return handler(url, options.signal)
	})
}

test("pins deeply immutable browser presets with exact URLs and official SRI", () => {
	assert.ok(Object.isFrozen(PRESETS))
	assert.ok(PRESETS.every(Object.isFrozen))
	assert.deepEqual(PRESETS, [
		{ id: "echarts", name: "echarts", version: "5.6.0", file: "echarts.min.js", type: "script",
			url: "https://cdnjs.cloudflare.com/ajax/libs/echarts/5.6.0/echarts.min.js",
			integrity: "sha512-XSmbX3mhrD2ix5fXPTRQb2FwK22sRMVQTpBP2ac8hX7Dh/605hA2QDegVWiAvZPiXIxOV0CbkmUjGionDpbCmw==" },
		{ id: "mermaid", name: "mermaid", version: "11.12.0", file: "mermaid.min.js", type: "script",
			url: "https://cdnjs.cloudflare.com/ajax/libs/mermaid/11.12.0/mermaid.min.js",
			integrity: "sha512-5TKaYvhenABhlGIKSxAWLFJBZCSQw7HTV7aL1dJcBokM/+3PNtfgJFlv8E6Us/B1VMlQ4u8sPzjudL9TEQ06ww==" }
	])
})

test("keyword search ranks the canonical name first and returns bounded metadata", async t => {
	intercept(t, url => {
		assert.equal(url.pathname, "/libraries")
		assert.equal(url.searchParams.get("search"), "chart.js")
		assert.equal(url.searchParams.get("fields"), "name,version,description")
		assert.equal(url.searchParams.get("limit"), "50")
		return Response.json({ results: [
			{ name: "chart.js-pro", version: "4.0.0", description: "Text" + newline + "x".repeat(600) },
			{ name: "../../sample", version: "1.0.0" },
			{ name: "unversioned", version: "latest" },
			{ ...pin, description: "Chart" + bidi + " tool" + nul, latest: "https://example.invalid/asset.js" },
			{ ...pin, version: "9.9.9" },
			{ name: "another-chart", version: "1.2.3" }
		] })
	})
	assert.deepEqual(await searchCdnjs({ query: " chart.js ", limit: 2 }), {
		kind: "libraries", libraries: [
			{ ...pin, description: "Chart  tool" },
			{ name: "chart.js-pro", version: "4.0.0", description: "Text " + "x".repeat(235) }
		], offset: 0, total: 3, nextOffset: null
	})
})

test("exact library lookup preserves canonical case and pages pinned versions", async t => {
	intercept(t, url => {
		assert.equal(url.pathname, "/libraries/Chart.js")
		assert.equal(url.searchParams.get("fields"), "name,versions")
		return Response.json({ name: pin.name, versions: ["3.0.0", "3.0.0", "latest", "2.1.0-rc.1", "1.0.0", 17] })
	})
	const name = pin.name
	assert.deepEqual(await searchCdnjs({ name, limit: 2 }), {
		kind: "versions", name, versions: ["3.0.0", "2.1.0-rc.1"], offset: 0, total: 3, nextOffset: 2
	})
	assert.deepEqual(await searchCdnjs({ name, offset: 2 }), {
		kind: "versions", name, versions: ["1.0.0"], offset: 2, total: 3, nextOffset: null
	})
})

test("files are deduplicated, filterable, paged, and limited to signed CSS or classic JS candidates", async t => {
	intercept(t, url => {
		assert.equal(url.pathname, "/libraries/Chart.js/1.2.3")
		assert.equal(url.searchParams.get("fields"), "name,version,files,sri")
		const omitted = ["sample.esm.js", "module/index.js", "sample.cjs", "sample.mjs", "font.woff2", "sample.js.map", "../escape.js", "%2e%2e/encoded.js"]
		return Response.json(release({
			files: [js, js, css, "locale/es.js", "unsigned.js", "bad-digest.js", ...omitted],
			sri: { ...release().sri, "locale/es.js": scriptSRI, "bad-digest.js": "sha512-AAA=",
				...Object.fromEntries(omitted.map(file => [file, scriptSRI])) }
		}))
	})
	assert.deepEqual(await searchCdnjs({ ...pin, limit: 1, offset: 1 }), {
		kind: "files", ...pin, files: [{ file: css, type: "style" }], offset: 1, total: 3, nextOffset: 2
	})
	assert.deepEqual(await searchCdnjs({ ...pin, fileFilter: "CHART.MIN" }), {
		kind: "files", ...pin, files: [{ file: js, type: "script" }], offset: 0, total: 1, nextOffset: null
	})
	assert.deepEqual((await searchCdnjs({ ...pin, offset: 2 })).files, [{ file: "locale/es.js", type: "script" }])
})

test("each import requests only metadata and yields a canonical, deterministic record", async t => {
	const { name } = pin
	const version = "1.2.3-rc.1+Build"
	const fetch = intercept(t, url => {
		assert.equal(url.pathname, "/libraries/Chart.js/1.2.3-rc.1%2BBuild")
		return Response.json(release({ version, latest: "https://example.invalid/irrelevant.js" }))
	})
	const script = await importCdnjs({ name, version, file: js })
	const style = await importCdnjs({ name, version, file: css })
	assert.equal(fetch.mock.callCount(), 2)
	const url = "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/1.2.3-rc.1%2BBuild/dist/chart.min.js"
	assert.deepEqual(script, {
		id: `cdnjs:${createHash("sha256").update(url).digest("hex")}`, name, version, file: js, type: "script", url, integrity: scriptSRI
	})
	assert.ok(Object.isFrozen(script))
	assert.equal(style.type, "style")
	assert.equal(style.integrity, styleSRI)
	assert.notEqual(style.id, script.id)
	assert.deepEqual(await importCdnjs({ name, version, file: js }), script)
})

test("rejects unsupported input before contacting the catalog", async t => {
	const fetch = intercept(t, () => assert.fail("unexpected request for invalid input"))
	const asset = { ...pin, file: js }
	for (const name of ["https://example.invalid", "//evil.invalid", "@scope/name", "sample" + nul, "sample" + tab, "../sample"]) {
		await assert.rejects(importCdnjs({ ...asset, name }), /exact canonical/)
	}
	for (const version of ["latest", "^1.2.3", "~1.2.3", "1.x", "1.2", "1a2b3", "1.2.3" + newline, "1.2.3/anything", "1.2.3-%20", "1.2.3-ſ"]) {
		await assert.rejects(importCdnjs({ ...asset, version }), /exact cdnjs version/)
	}
	for (const file of [
		"", "//example.invalid/x.js", "https://example.invalid/x.js", "/x.js", "a//x.js", "./x.js", "a/../main.js",
		"dist" + backslash + "a.js", "dist/%2e%2e/x.js", "a.js?next=foo", "a.css#x", "a.js" + newline, "K.js", "a.cjs.js",
		"a.esm-browser.js", "a.mjs", "esm/a.js", "a.bundler.js", "a.wasm", "a.css.map", "x".repeat(130) + ".js"
	]) await assert.rejects(importCdnjs({ ...asset, file }), /safe relative/)
	for (const input of [
		{}, { version: "1.2.3" }, { query: "", ...pin }, { query: "   " }, { query: "https://example.invalid" },
		{ query: "x" + bidi }, { query: "x", limit: 51 }, { query: "x", limit: 2.5 }, { query: "x", offset: 1 },
		{ name: pin.name, fileFilter: "main" }, { ...pin, fileFilter: "x" + newline }, { ...pin, offset: 10_001 }
	]) await assert.rejects(searchCdnjs(input))
	assert.equal(fetch.mock.callCount(), 0)
})

test("does not accept aliases, version substitution, case mismatches, or an unlisted path", async t => {
	const asset = { ...pin, file: js }
	let payload = release({ name: "chart.js" })
	intercept(t, () => Response.json(payload))
	await assert.rejects(importCdnjs(asset), /exact requested release/)
	payload = release({ version: "1.2.4" })
	await assert.rejects(importCdnjs(asset), /exact requested release/)
	payload = release({ files: [js.toUpperCase()] })
	await assert.rejects(importCdnjs(asset), /exact file path is not listed/)
})

test("rejects weak, malformed or noncanonical SRI and accepts standard SHA-256", async t => {
	let value
	intercept(t, () => Response.json(release({ sri: { [js]: value } })))
	for (const invalid of [
		undefined, null, "", sign("sha1", "example"), "sha512-AA==", scriptSRI.slice(0, -2), scriptSRI + newline,
		`${scriptSRI} ${styleSRI}`, `${scriptSRI}?option`, `sha256-${"A".repeat(42)}B=`
	]) {
		value = invalid
		await assert.rejects(importCdnjs({ ...pin, file: js }), /no valid official SRI/)
	}
	value = sign("sha256", "example")
	assert.equal((await importCdnjs({ ...pin, file: js })).integrity, value)
})

test("refuses redirects, failed HTTP, malformed JSON, and bad metadata shapes or MIME", async t => {
	let response
	intercept(t, () => response)
	for (const [invalid, reason] of [
		[Response.redirect("https://example.invalid"), /HTTP 302/],
		[new Response(null, { status: 404 }), /HTTP 404/],
		[new Response("<html>retry elsewhere</html>", { headers: { "content-type": "text/html" } }), /unexpected content type/],
		[new Response("{", { headers: { "content-type": "application/json" } }), /invalid metadata/],
		[Response.json({ results: "not an array" }), /invalid metadata/]
	]) {
		response = invalid
		await assert.rejects(searchCdnjs({ query: "sample" }), reason)
	}
})

test("checks advertised and streamed size and cancels oversized bodies", async t => {
	let cancelled = 0
	const large = new Uint8Array(2 ** 20)
	const stream = () => new ReadableStream({
		start(controller) { controller.enqueue(large); controller.enqueue(Uint8Array.of(0)) },
		cancel() { cancelled++ }
	})
	let headers = { "content-type": "application/json", "content-length": String(large.length + 1) }
	intercept(t, () => new Response(stream(), { headers }))
	await assert.rejects(searchCdnjs({ query: "sample" }), /byte limit/)
	assert.equal(cancelled, 1)
	headers = { "content-type": "application/json" }
	await assert.rejects(searchCdnjs({ query: "sample" }), /byte limit/)
	assert.equal(cancelled, 2)
})

test("caller cancellation reaches pending metadata and pre-aborted requests never fetch", async t => {
	const controller = new AbortController()
	const reason = new Error("caller cancelled")
	const fetch = intercept(t, (url, signal) => new Promise((resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), { once: true })
	}))
	const pending = searchCdnjs({ query: "sample" }, controller.signal)
	controller.abort(reason)
	await assert.rejects(pending, error => error === reason)
	await assert.rejects(searchCdnjs({ query: "sample" }, controller.signal), error => error === reason)
	assert.equal(fetch.mock.callCount(), 1)
})

test("deadline propagates through response streaming", async t => {
	const deadline = new AbortController()
	const timeout = new DOMException("test deadline", "TimeoutError")
	const { promise: started, resolve: markStarted } = Promise.withResolvers()
	t.mock.method(AbortSignal, "timeout", milliseconds => {
		assert.equal(milliseconds, 8_000)
		return deadline.signal
	})
	intercept(t, (url, signal) => new Response(new ReadableStream({
		pull(controller) {
			signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
			markStarted()
		}
	}), { headers: { "content-type": "application/json" } }))
	const pending = searchCdnjs({ query: "sample" })
	await started
	deadline.abort(timeout)
	await assert.rejects(pending, error => error === timeout)
})
