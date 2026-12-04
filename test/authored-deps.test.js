/**
 * Behavior tests for the static authored-dependency rules: hand-written
 * external scripts/styles never load (managed selection only), diagnostics
 * are batched with author line/column, and permitted inline/image/font
 * constructs pass. Assertions target structured fields and stable tokens
 * (IDs, URLs, tool names), never exact message typography.
 * @module dsh-pmr/test/authored-deps
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"

import { assertAuthoredDependencies } from "../lib/authored-deps.js"
import { PRESETS } from "../lib/cdnjs.js"

const echarts = PRESETS.find(({ id }) => id === "echarts")
const importedStyleUrl = "https://cdnjs.cloudflare.com/ajax/libs/card-style/1.0.0/main.css"
const importedStyle = Object.freeze({
	id: `cdnjs:${createHash("sha256").update(importedStyleUrl).digest("hex")}`,
	name: "card-style",
	version: "1.0.0",
	file: "main.css",
	type: "style",
	url: importedStyleUrl,
	integrity: "sha512-fixture"
})
/** Same asset as the preset under a session import id, as import_cdnjs_lib can produce. */
const echartsAlias = Object.freeze({ ...echarts, id: "cdnjs:echarts-alias" })

/** Card context: registered session imports plus the IDs selected for this card. */
const context = (selectedIds = [], imports = []) => ({ imports: new Map(imports.map((asset) => [asset.id, asset])), selectedIds })

/** 1-based line/column of the n-th (default first) occurrence of needle in the author HTML. */
function positionOf(html, needle, occurrence = 1) {
	let offset = -1
	for (let count = 0; count < occurrence; count++) offset = html.indexOf(needle, offset + 1)
	assert.notEqual(offset, -1, `fixture must contain ${needle} x${occurrence}`)
	const before = html.slice(0, offset)
	return { line: before.split("\n").length, column: offset - before.lastIndexOf("\n") }
}

/** Assert that html is rejected and return the thrown error carrying structured violations. */
function rejection(html, options) {
	try {
		assertAuthoredDependencies(html, options)
	} catch (error) {
		assert.ok(Array.isArray(error.violations), `expected error.violations, got: ${error.stack}`)
		return error
	}
	return assert.fail("expected authored dependency violations")
}

/** Assert the rejection reports exactly the expected violations in document order. */
function expectRejection(html, options, expected) {
	const error = rejection(html, options)
	assert.equal(error.violations.length, expected.length, error.message)
	for (const [index, { at, ...fields }] of expected.entries()) {
		const violation = error.violations[index]
		const where = `violation ${index} in: ${error.message}`
		assert.deepEqual({ line: violation.line, column: violation.column }, at, where)
		for (const [key, value] of Object.entries(fields)) assert.deepEqual(violation[key], value, where)
	}
	return error
}

/** Guidance an unmatched violation must point to instead of guessing an id, version, or CDN. */
const DISCOVERY = [/pmr\.search_cdnjs_lib/, /pmr\.import_cdnjs_lib/]

test("inline code and styles, images, fonts, their preloads, and escaped code examples pass", () => {
	const allowed = [
		"<p>没有外部依赖</p>",
		'<script>console.log("inline")</script>',
		'<script type="module">const value = 1; console.log(value)</script>',
		"<style>body { color: var(--pmr-text) }</style>",
		'<svg viewBox="0 0 10 10"><style>circle { fill: var(--pmr-accent) }</style><circle cx="5" cy="5" r="4"/></svg>',
		'<div style="color: var(--pmr-dim); background-image: url(\'https://example.com/bg.png\')">x</div>',
		'<style>body { background: url("https://example.com/bg.png") no-repeat }</style>',
		'<style>@font-face { font-family: Demo; src: url(https://example.com/demo.woff2) format("woff2") }</style>',
		'<img src="https://example.com/photo.png" alt="图表">',
		'<img srcset="https://example.com/photo@2x.png 2x" src="https://example.com/photo.png" alt="">',
		'<picture><source srcset="https://example.com/chart.webp" type="image/webp"><img src="https://example.com/chart.png" alt=""></picture>',
		'<svg viewBox="0 0 10 10"><image href="https://example.com/logo.png" width="10" height="10"/></svg>',
		'<link rel="preload" as="image" href="https://example.com/hero.png">',
		'<link rel="preload" as="font" type="font/woff2" href="https://example.com/font.woff2" crossorigin>',
		'<link rel="preload" href="https://example.com/font.woff2" as="font" crossorigin>',
		'<pre><code>&lt;script src="https://example.com/demo.js"&gt;&lt;/script&gt;</code></pre>',
		'<p>示例：<code>&lt;link rel="stylesheet" href="https://example.com/demo.css"&gt;</code></p>',
		'<textarea><script src="https://example.com/demo.js"></script></textarea>',
		'<script>const example = \'<script src="https://example.com/demo.js"><\\/script>\'; document.body.textContent = example</script>'
	]
	for (const html of allowed) assert.doesNotThrow(() => assertAuthoredDependencies(html, context()), html)
	assert.doesNotThrow(() => assertAuthoredDependencies(allowed.join("\n"), context([importedStyle.id], [importedStyle])))
})

test("a hand-written script tag is rejected even at a preset URL and recommends exactly that ID", () => {
	const html = `<div id="chart"></div>\n<script src="${echarts.url}"></script>`
	const at = positionOf(html, "<script")
	const fields = { kind: "external-script", url: echarts.url, matchedId: "echarts", matchedType: "script" }
	const error = expectRejection(html, context(), [{ at, ...fields, selected: false }])
	const [recommendation] = error.violations
	assert.match(recommendation.message, /["\']echarts["\']/)
	assert.match(recommendation.message, /dependencies/)
	assert.ok(error.message.includes(recommendation.message))
	// Already selected: still rejected, but the only fix is removing the tag.
	const selected = expectRejection(html, context(["echarts"]), [{ at, ...fields, selected: true }]).violations[0].message
	assert.match(selected, /remove/i)
	assert.doesNotMatch(selected, /\b(add|select)\b|dependencies/i)
	// Selection through an alias import of the same file counts as selected; the canonical preset id is named.
	expectRejection(html, context([echartsAlias.id], [echartsAlias]), [{ at, ...fields, selected: true }])
	// Copying the managed tag verbatim (SRI, crossorigin, data attribute) changes nothing.
	const mimic = `<script src="${echarts.url}" integrity="${echarts.integrity}" crossorigin="anonymous" data-pmr-dependency="echarts"></script>`
	expectRejection(mimic, context(["echarts"]), [{ at: positionOf(mimic, "<script"), ...fields, selected: true }])
})

test("a hand-written stylesheet link is rejected even at an imported URL and recommends that import ID", () => {
	const html = `<link rel="stylesheet" href="${importedStyle.url}">`
	const at = positionOf(html, "<link")
	const fields = { kind: "external-stylesheet", url: importedStyleUrl, matchedId: importedStyle.id, matchedType: "style" }
	const error = expectRejection(html, context([], [importedStyle]), [{ at, ...fields, selected: false }])
	assert.ok(error.violations[0].message.includes(importedStyle.id))
	// The same URL in a session without that import is just an unknown URL.
	const foreign = expectRejection(html, context(), [{ at, kind: "external-stylesheet", url: importedStyleUrl, matchedId: null, matchedType: null, selected: false }])
	assert.ok(!foreign.message.includes(importedStyle.id))
	for (const pattern of DISCOVERY) assert.match(foreign.violations[0].message, pattern)
	// Already selected: only remove.
	const selected = expectRejection(html, context([importedStyle.id], [importedStyle]), [{ at, ...fields, selected: true }]).violations[0].message
	assert.match(selected, /remove/i)
	assert.doesNotMatch(selected, /\b(add|select)\b|dependencies/i)
	// A preset script URL used as a stylesheet is still a hand-written external resource.
	const swapped = expectRejection(html.replace(importedStyle.url, echarts.url), context(), [{ at, kind: "external-stylesheet", url: echarts.url, matchedId: "echarts", matchedType: "script" }]).violations[0].message
	assert.match(swapped, /script/)
})

test("URLs without an exact registered match are rejected without guessing a version, CDN, or ID", () => {
	const cases = [
		{ url: echarts.url.replace(echarts.version, "5.5.1"), substitutes: echarts.url },
		{ url: `https://cdn.jsdelivr.net/npm/echarts@${echarts.version}/dist/echarts.min.js`, substitutes: echarts.url },
		{ url: `${echarts.url}?v=1` },
		{ url: "https://unpkg.com/lucide@0.460.0/dist/umd/lucide.min.js" }
	]
	for (const { url, substitutes } of cases) {
		const html = `<script src="${url}"></script>`
		const error = expectRejection(html, context(["echarts"], [importedStyle]), [{ at: positionOf(html, "<script"), kind: "external-script", url, matchedId: null, matchedType: null, selected: false }])
		const { message } = error.violations[0]
		assert.ok(error.message.includes(url), `echo the authored URL: ${error.message}`)
		assert.doesNotMatch(message, /["\']echarts["\']/)
		if (substitutes !== undefined) assert.ok(!message.includes(substitutes))
		for (const pattern of DISCOVERY) assert.match(message, pattern)
	}
})

test("every external script or stylesheet form is rejected at its construct position", () => {
	const script = "https://example.com/a.js"
	const style = "https://example.com/a.css"
	const forms = [
		{ form: `<script src="${script}"></script>`, kind: "external-script", url: script },
		{ form: `<script type="module" src="${script}"></script>`, kind: "external-script", url: script },
		{ form: `<script defer src="${script}"></script>`, kind: "external-script", url: script },
		{ form: `<script src="${script}" integrity="sha512-AAAA" crossorigin="anonymous"></script>`, kind: "external-script", url: script },
		{ form: `<script\n  src="${script}"\n></script>`, kind: "external-script", url: script },
		{ form: `<SCRIPT SRC="${script}"></SCRIPT>`, kind: "external-script", url: script },
		{ form: `<script src=\'${script}\'></script>`, kind: "external-script", url: script },
		{ form: `<script src=${script}></script>`, kind: "external-script", url: script },
		{ form: '<script src="./app.js"></script>', kind: "external-script", url: "./app.js" },
		{ form: '<script src="//cdn.example.com/a.js"></script>', kind: "external-script", url: "//cdn.example.com/a.js" },
		{ form: '<script src="https://example.com/a.js?x=1&amp;y=2"></script>', kind: "external-script", url: "https://example.com/a.js?x=1&y=2" },
		{ form: `<link rel="stylesheet" href="${style}">`, kind: "external-stylesheet", url: style },
		{ form: `<link rel="stylesheet" href="${style}" media="print">`, kind: "external-stylesheet", url: style },
		{ form: `<link rel="alternate stylesheet" href="${style}">`, kind: "external-stylesheet", url: style },
		{ form: `<link rel=" stylesheet " href="${style}">`, kind: "external-stylesheet", url: style },
		{ form: `<link rel="stylesheet" href="${style}"/>`, kind: "external-stylesheet", url: style },
		{ form: `<link rel=stylesheet href=${style}>`, kind: "external-stylesheet", url: style },
		{ form: `<LINK REL="STYLESHEET" HREF="${style}">`, kind: "external-stylesheet", url: style },
		{ form: `<svg><script href="${script}"></script></svg>`, kind: "external-script", url: script, needle: "<script" },
		{ form: `<template><script src="${script}"></script></template>`, kind: "external-script", url: script, needle: "<script" },
		// foreignObject content is HTML namespace, so this script really executes.
		{ form: `<svg><foreignObject><script src="${script}"></script></foreignObject></svg>`, kind: "external-script", url: script, needle: "<script" }
	]
	for (const { form, kind, url, needle = form } of forms) {
		const html = `<p>正文</p>\n${form}\n<p>结尾</p>`
		expectRejection(html, context(), [{ at: positionOf(html, needle), kind, url, matchedId: null, matchedType: null, selected: false }])
	}
})

test("script/style preloads and modulepreload are rejected while font and image preloads pass", () => {
	const href = "https://example.com/asset"
	const rejected = [
		[`<link rel="preload" as="script" href="${href}">`, "preload-script"],
		[`<link rel="preload" href="${href}" as="script">`, "preload-script"],
		[`<link rel="preload" as="SCRIPT" href="${href}">`, "preload-script"],
		[`<link rel="preload" as="style" href="${href}">`, "preload-style"],
		[`<link rel="modulepreload" href="${href}">`, "modulepreload"]
	]
	for (const [form, kind] of rejected) {
		const html = `<p>正文</p>\n${form}`
		expectRejection(html, context(), [{ at: positionOf(html, form), kind, url: href, matchedId: null, matchedType: null, selected: false }])
	}
	for (const form of [`<link rel="preload" as="font" href="${href}" crossorigin>`, `<link rel="preload" as="image" href="${href}">`]) {
		assert.doesNotThrow(() => assertAuthoredDependencies(form, context()), form)
	}
})

test("CSS @import inside inline or SVG styles is rejected at the @import position; comments are not imports", () => {
	const fontCss = "https://fonts.googleapis.com/css2?family=Inter"
	const html = [
		"<style>",
		'  /* @import url("https://example.com/commented.css"); */',
		`  @import url("${fontCss}");`,
		"  body { color: var(--pmr-text) }",
		"</style>"
	].join("\n")
	const error = expectRejection(html, context(), [{ at: { line: 3, column: 3 }, kind: "css-import", url: fontCss, matchedId: null, matchedType: null, selected: false }])
	assert.ok(!error.message.includes("commented.css"))
	const quoted = '<style>@import "https://example.com/print.css" print;</style>'
	expectRejection(quoted, context(), [{ at: positionOf(quoted, "@import"), kind: "css-import", url: "https://example.com/print.css" }])
	const nested = "<style>@media print { @import url(https://example.com/p.css) }</style>"
	expectRejection(nested, context(), [{ at: positionOf(nested, "@import"), kind: "css-import", url: "https://example.com/p.css" }])
	const svg = `<svg><style>@import url("${fontCss}"); circle { fill: red }</style></svg>`
	expectRejection(svg, context(), [{ at: positionOf(svg, "@import"), kind: "css-import", url: fontCss }])
})

test("positions are 1-based author line and column", () => {
	const svg = '<svg><style>/*&amp;*/ &commat;import "a.css";<![CDATA[@import "b.css";]]></style></svg>'
	expectRejection(svg, context(), [
		{ at: positionOf(svg, "&commat;"), url: "a.css" },
		{ at: positionOf(svg, "@import"), url: "b.css" }
	])
	const html = '\n\n  <script src="https://example.com/a.js"></script>\n'
	expectRejection(html, context(), [{ at: { line: 3, column: 3 }, kind: "external-script", url: "https://example.com/a.js" }])
})

test("multiple violations in one response are all reported in document order, then pass once removed", () => {
	const unknown = `https://cdn.jsdelivr.net/npm/echarts@${echarts.version}/dist/echarts.min.js`
	const moduleUrl = "https://example.com/m.js"
	const preloaded = "https://example.com/a.js"
	const fontCss = "https://fonts.googleapis.com/css2?family=Inter"
	const lines = [
		"<h2>销量</h2>",
		`<link rel="stylesheet" href="${importedStyle.url}">`,
		`<script src="${echarts.url}"></script>`,
		"<style>",
		`  @import url("${fontCss}");`,
		"  body { color: var(--pmr-text) }",
		"</style>",
		`<script src="${unknown}"></script>`,
		`<link rel="modulepreload" href="${moduleUrl}">`,
		`<link rel="preload" as="script" href="${preloaded}">`,
		'<img src="https://example.com/ok.png" alt="">',
		'<script>document.body.classList.add("ready")</script>'
	]
	const html = lines.join("\n")
	const options = context([importedStyle.id], [importedStyle])
	const error = expectRejection(html, options, [
		{ at: positionOf(html, "<link"), kind: "external-stylesheet", url: importedStyleUrl, matchedId: importedStyle.id, matchedType: "style", selected: true },
		{ at: positionOf(html, "<script"), kind: "external-script", url: echarts.url, matchedId: "echarts", matchedType: "script", selected: false },
		{ at: positionOf(html, "@import"), kind: "css-import", url: fontCss, matchedId: null, matchedType: null, selected: false },
		{ at: positionOf(html, `<script src="${unknown}">`), kind: "external-script", url: unknown, matchedId: null, matchedType: null, selected: false },
		{ at: positionOf(html, "<link", 2), kind: "modulepreload", url: moduleUrl, matchedId: null, matchedType: null, selected: false },
		{ at: positionOf(html, "<link", 3), kind: "preload-script", url: preloaded, matchedId: null, matchedType: null, selected: false }
	])
	assert.equal(error.violations.map(({ line }) => line).join(), "2,3,5,8,9,10")
	// The author can locate every offending construct: URL shown, recommendation included verbatim.
	for (const violation of error.violations) {
		assert.ok(error.message.includes(violation.url), violation.url)
		assert.ok(error.message.includes(violation.message))
	}
	assert.doesNotMatch(error.message, /ok\.png|"ready"/)
	const offending = [importedStyleUrl, echarts.url, "@import", unknown, moduleUrl, preloaded]
	const fixed = lines.filter((line) => !offending.some((token) => line.includes(token))).join("\n")
	assert.equal(lines.length - fixed.split("\n").length, 6)
	assert.doesNotThrow(() => assertAuthoredDependencies(fixed, options))
})
