/**
 * Static check that card HTML loads external code only through managed
 * dependencies. Hand-authored <script src>, SVG script hrefs, stylesheet and
 * preload links and CSS @import are collected in document order, each with its
 * author line/column, a bounded snippet and a concrete fix, then reported as
 * one error. The HTML is parsed the way a browser parses the fragment, so
 * inline JS/CSS, images, fonts, escaped code samples, raw-text bodies and
 * comments stay untouched; nothing is rewritten and no JavaScript is analyzed.
 * @module dsh-pmr/authored-deps
 */

import * as csstree from "css-tree"
import { DecodingMode, EntityDecoder, htmlDecodeTree } from "entities/decode"
import { parseFragment } from "parse5"

import { PRESETS } from "./cdnjs.js"

const NS_HTML = "http://www.w3.org/1999/xhtml"
const NS_SVG = "http://www.w3.org/2000/svg"
const SNIPPET_LIMIT = 120
const URL_LIMIT = 240
const ASCII_WHITESPACE = /[\t\n\f\r ]+/u
const LABELS = {
	"external-script": "authored external script",
	"external-stylesheet": "authored external stylesheet link",
	"css-import": "CSS @import inside a <style> element",
	"preload-script": "script preload",
	"preload-style": "stylesheet preload",
	modulepreload: "modulepreload"
}
const PIN_GUIDANCE =
	"use pmr.search_cdnjs_lib and pmr.import_cdnjs_lib to pin an exact supported file, then select its ID in dependencies."

/**
 * Refuse hand-authored external dependencies in card HTML.
 *
 * @param {string} html - authored fragment, before managed tags are prepended.
 * @param {{imports?: Map<string, object>, selectedIds?: string[]}} options
 *   session imports (id -> pinned asset) and the dependency ids selected for this card.
 * @returns {void} nothing when the HTML only uses managed dependencies.
 * @throws {Error} one error listing every occurrence sorted by location; the
 *   `violations` property carries the structured details.
 */
export function assertAuthoredDependencies(html, { imports, selectedIds } = {}) {
	if (typeof html !== "string") throw new TypeError("html must be a string")
	// No authored dependency can exist without one of these element names; parse every candidate.
	if (!/<(?:link|script|style)\b/i.test(html)) return
	const registry = indexAssets(imports)
	const context = { html, registry, selected: selectedAssetKeys(selectedIds, registry), violations: [] }
	scanHtml(context)
	const { violations } = context
	if (violations.length === 0) return
	const starts = lineStarts(html)
	for (const violation of violations) Object.assign(violation, positionAt(starts, violation.offset))
	violations.sort((a, b) => a.offset - b.offset)
	const error = new Error(formatViolations(violations))
	error.violations = Object.freeze(violations.map((violation) => Object.freeze(violation)))
	throw error
}

/** Registered assets by exact URL and by id; presets take precedence over session imports. */
function indexAssets(imports) {
	const byUrl = new Map(), byId = new Map()
	for (const asset of [...PRESETS, ...(imports?.values() ?? [])]) {
		byId.set(asset.id, asset)
		if (!byUrl.has(asset.url)) byUrl.set(asset.url, [])
		byUrl.get(asset.url).push(asset)
	}
	return { byUrl, byId }
}

/** Selected files as type+url keys, so an alias record of the same file counts too. */
function selectedAssetKeys(selectedIds, registry) {
	const keys = new Set()
	for (const id of Array.isArray(selectedIds) ? selectedIds : []) {
		const asset = typeof id === "string" ? registry.byId.get(id) : undefined
		if (asset !== undefined) keys.add(`${asset.type}\n${asset.url}`)
	}
	return keys
}

function scanHtml(context) {
	let fragment
	try {
		fragment = parseFragment(context.html, { sourceCodeLocationInfo: true, scriptingEnabled: true })
	} catch (error) {
		throw new Error(`could not parse the card HTML to check authored dependencies: ${error.message}`)
	}
	// Iterative document-order walk; template content is inspected like ordinary markup.
	const pending = [...fragment.childNodes].reverse()
	while (pending.length > 0) {
		const node = pending.pop()
		if (node.tagName === undefined) continue
		const children = node.content?.childNodes ?? node.childNodes ?? []
		for (let index = children.length - 1; index >= 0; index -= 1) pending.push(children[index])
		inspectElement(node, context)
	}
}

function inspectElement(node, context) {
	const { tagName, namespaceURI } = node
	if (tagName === "script") {
		// HTML scripts fetch src; SVG scripts fetch href/xlink:href (both parse to name "href").
		const attribute = namespaceURI === NS_HTML ? attributeNamed(node, "src") : namespaceURI === NS_SVG ? attributeNamed(node, "href") : undefined
		if (attribute !== undefined) addTagViolation(context, node, "external-script", attribute, "script")
	} else if (tagName === "style" && (namespaceURI === NS_HTML || namespaceURI === NS_SVG)) {
		inspectStyle(node, context)
	} else if (tagName === "link" && namespaceURI === NS_HTML) {
		inspectLink(node, context)
	}
}

function inspectLink(node, context) {
	const href = attributeNamed(node, "href")
	if (href === undefined) return
	const rel = (attributeNamed(node, "rel")?.value ?? "").toLowerCase().split(ASCII_WHITESPACE)
	const destination = attributeNamed(node, "as")?.value.toLowerCase()
	if (rel.includes("stylesheet")) {
		addTagViolation(context, node, "external-stylesheet", href, "style")
	} else if (rel.includes("modulepreload")) {
		addTagViolation(context, node, "modulepreload", href, "script")
	} else if (rel.includes("preload") && (destination === "script" || destination === "style")) {
		addTagViolation(context, node, `preload-${destination}`, href, destination)
	}
}

function addTagViolation(context, node, kind, attribute, type) {
	const url = attribute.value
	const location = node.sourceCodeLocation
	const offset = location?.startTag?.startOffset ?? location?.startOffset ?? 0
	const managed = describeAsset(context, url, type)
	context.violations.push({
		kind,
		offset,
		snippet: tagSnippet(context.html, node, attribute),
		url,
		matchedId: managed.matched?.id ?? null,
		matchedType: managed.matched?.type ?? null,
		selected: managed.selected,
		message: withUrl(recommendation(kind, managed, type), url)
	})
}

function inspectStyle(node, context) {
	// Foreign-content <style> is not RAWTEXT: parse5 decodes character references there.
	const decodeReferences = node.namespaceURI !== NS_HTML
	const pieces = []
	let length = 0
	for (const child of node.childNodes ?? []) {
		if (child.nodeName !== "#text") continue
		const location = child.sourceCodeLocation
		const raw = context.html.slice(location.startOffset, location.endOffset)
		let text = raw
		let map = null
		if (decodeReferences) {
			map = alignSourceOffsets(raw, child.value)
			text = child.value
		}
		pieces.push({ text, start: length, rawStart: location.startOffset, map })
		length += text.length
	}
	if (pieces.length === 0) return
	const css = pieces.map((piece) => piece.text).join("")
	// css-tree offsets are JS string indexes; map them back onto the author source.
	const toHtmlOffset = (cssIndex) => {
		const piece = [...pieces].reverse().find((candidate) => cssIndex >= candidate.start) ?? pieces[0]
		const local = Math.min(Math.max(cssIndex - piece.start, 0), piece.text.length)
		return piece.rawStart + (piece.map === null ? local : piece.map[local])
	}
	for (const atRule of findImports(css)) {
		const start = toHtmlOffset(atRule.start)
		const end = Math.max(toHtmlOffset(atRule.end), start)
		const managed = describeAsset(context, atRule.url, "style")
		context.violations.push({
			kind: "css-import",
			offset: start,
			snippet: bound(context.html.slice(start, end)),
			url: atRule.url,
			matchedId: managed.matched?.id ?? null,
			matchedType: managed.matched?.type ?? null,
			selected: atRule.url !== null && managed.selected,
			message: withUrl(recommendation("css-import", managed, "style"), atRule.url)
		})
	}
}

/** Registered records for one exact URL: the same kind first, the other kind only to explain a mismatch. */
function describeAsset(context, url, type) {
	const candidates = context.registry.byUrl.get(url) ?? []
	const sameKind = candidates.find((asset) => asset.type === type) ?? null
	const otherKind = candidates.find((asset) => asset.type !== type) ?? null
	return {
		matched: sameKind ?? otherKind,
		sameKind,
		selected: context.selected.has(`${type}\n${url}`)
	}
}

function recommendation(kind, managed, type) {
	const { sameKind, matched, selected } = managed
	const thing = kind === "css-import" ? "the @import" : kind.includes("preload") ? "the preload" : "the tag"
	const remove = `remove ${thing}`
	if (selected) return `${remove}; "${sameKind.id}" is already selected for this card`
	if (sameKind) return `${remove} and add "${sameKind.id}" to dependencies`
	const mismatch = matched ? ` This URL identifies a managed ${matched.type}, not a ${type}.` : ""
	return `${remove}.${mismatch} If needed, ${PIN_GUIDANCE}`
}

const withUrl = (sentence, url) => (url === null ? sentence : `${sentence} (url: ${truncate(url, URL_LIMIT)})`)

function attributeNamed(node, name) {
	return node.attrs.find((attribute) => attribute.name === name)
}

/** Whole element when short, otherwise the start tag, otherwise the tag with the offending attribute. */
function tagSnippet(html, node, attribute) {
	const location = node.sourceCodeLocation
	const startTag = location?.startTag
	if (startTag === undefined || startTag === null) return `<${node.tagName}>`
	const start = startTag.startOffset
	const endTag = location.endTag
	if (endTag != null && endTag.endOffset - start <= SNIPPET_LIMIT) return bound(html.slice(start, endTag.endOffset))
	const tag = html.slice(start, startTag.endOffset)
	if (tag.length <= SNIPPET_LIMIT) return bound(tag)
	const attributeKey = attribute.prefix ? `${attribute.prefix}:${attribute.name}` : attribute.name
	const attributeLocation = location.attrs?.[attributeKey]
	const attributeSource = attributeLocation === undefined ? "" : html.slice(attributeLocation.startOffset, attributeLocation.endOffset)
	return bound(`<${node.tagName} … ${attributeSource}>`)
}

function truncate(text, limit) {
	return text.length > limit ? text.slice(0, limit - 1) + "…" : text
}

/** Bounded, single-line source excerpt. */
function bound(text) {
	return truncate(text.replace(/\s+/gu, " "), SNIPPET_LIMIT)
}

/** Collect CSS at-rule tokens at rule boundaries, never text in comments, strings or url()s. */
function findImports(css) {
	const T = csstree.tokenTypes, found = []
	let boundary = true, depth = 0, awaitingUrl = null
	csstree.tokenize(css, (type, start, end) => {
		if (type === T.WhiteSpace || type === T.Comment) return
		const token = () => css.slice(start, end)
		if (awaitingUrl) {
			if (type === T.Url) awaitingUrl.url = csstree.url.decode(token())
			else if (type === T.String) awaitingUrl.url = csstree.string.decode(token())
			else if (type === T.Function && csstree.ident.decode(token().slice(0, -1)).toLowerCase() === "url") {
				depth++; return // A quoted url() has a separate string token.
			}
			awaitingUrl.end = end
			awaitingUrl = null
		}
		if (depth === 0 && boundary && type === T.AtKeyword && csstree.ident.decode(token().slice(1)).toLowerCase() === "import") {
			awaitingUrl = { start, end, url: null }
			found.push(awaitingUrl)
		}
		if (type === T.Function || type === T.LeftParenthesis || type === T.LeftSquareBracket) depth++
		else if (type === T.RightParenthesis || type === T.RightSquareBracket) depth = Math.max(0, depth - 1)
		boundary = depth === 0 && (type === T.LeftCurlyBracket || type === T.RightCurlyBracket || type === T.Semicolon || type === T.CDO || type === T.CDC)
	})
	return found
}

/** SVG style text is decoded by HTML parsing. Keep the source index of each UTF-16 unit. */
function alignSourceOffsets(raw, decoded) {
	if (raw === decoded) return null
	const map = []
	let emitted = 0, cdata = false
	const decoder = new EntityDecoder(htmlDecodeTree, cp => { emitted += cp > 0xffff ? 2 : 1 })
	for (let i = 0; i < raw.length;) {
		if (!cdata && raw.startsWith("<![CDATA[", i)) { cdata = true; i += 9; continue }
		if (cdata && raw.startsWith("]]>", i)) { cdata = false; i += 3; continue }
		const start = i
		if (!cdata && raw[i] === "&") {
			emitted = 0
			decoder.startEntity(DecodingMode.Legacy)
			let consumed = decoder.write(raw, i + 1)
			if (consumed < 0) consumed = decoder.end()
			if (consumed > 0) {
				for (let n = 0; n < emitted; n++) map.push(start)
				i += consumed; continue
			}
		}
		map.push(start)
		i += raw.startsWith("\r\n", i) ? 2 : 1
	}
	map.push(raw.length)
	return map
}

function lineStarts(html) {
	const starts = [0]
	for (let index = 0; index < html.length; index += 1) {
		const code = html.charCodeAt(index)
		if (code === 10) starts.push(index + 1)
		else if (code === 13) {
			if (html.charCodeAt(index + 1) === 10) index += 1
			starts.push(index + 1)
		}
	}
	return starts
}

/** 1-based line and column of a source offset; CR, LF and CRLF each end one line. */
function positionAt(starts, offset) {
	let low = 0
	let high = starts.length - 1
	while (low < high) {
		const middle = (low + high + 1) >> 1
		if (starts[middle] <= offset) low = middle
		else high = middle - 1
	}
	return { line: low + 1, column: offset - starts[low] + 1 }
}

function formatViolations(violations) {
	const header =
		"PMR cards load external JS/CSS only through managed, integrity-pinned dependencies selected by id; " +
		`${violations.length} hand-authored occurrence(s) found. Fix every item below, then preview again:`
	const entries = violations.map((violation, index) =>
		[
			`${index + 1}. line ${violation.line}, column ${violation.column}: ${LABELS[violation.kind]}`,
			`   ${violation.snippet}`,
			`   fix: ${violation.message}`
		].join("\n")
	)
	return [header, ...entries].join("\n")
}
