/**
 * Theme-adaptive core tests: the card base stylesheet must (1) fall back to
 * a faithful DSH-like light palette by default, (2) switch every --pmr-*
 * token to the dark palette under prefers-color-scheme: dark, and (3) let
 * bridged host tokens (collected from <body> in the real client) win over
 * both fallbacks, with the host color-scheme pinned on :root.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const source = readFileSync(fileURLToPath(new URL("../client.js", import.meta.url)), "utf8")
;(0, eval)(source)
const CORE = globalThis.__PMR_CORE__
assert.ok(CORE, "client.js exposes __PMR_CORE__ on globalThis")

test("palettes cover every --pmr-* token in both themes", () => {
	const names = /--pmr-[a-z0-9-]+/g
	const lightVars = [...CORE.baseCss({}).matchAll(names)].map((m) => m[0])
	const unique = [...new Set(lightVars)]
	assert.ok(unique.length >= 14, "token set present: " + unique.join(","))
	for (const token of unique) {
		const key = token.replace("--pmr-", "")
		assert.ok(CORE.PALETTES.light[key] !== undefined, "light palette covers " + token)
		assert.ok(CORE.PALETTES.dark[key] !== undefined, "dark palette covers " + token)
	}
	assert.equal(CORE.PALETTES.dark.bg, "#151517")
	assert.equal(CORE.PALETTES.dark.text, "#f9fafb")
})

test("baseCss defaults to light palette with a dark media query", () => {
	const css = CORE.baseCss({})
	assert.ok(css.includes(":root{color-scheme:light dark;"), "declares color-scheme")
	assert.ok(css.includes("@media (prefers-color-scheme: dark){:root{"), "dark media query")
	assert.ok(css.includes("--pmr-text:var(--dsw-alias-label-primary,#0f1115);"), "light text fallback")
	assert.ok(css.includes("--pmr-text:var(--dsw-alias-label-primary,#f9fafb);"), "dark text fallback inside the query")
	assert.ok(css.includes("background:transparent"), "card background stays transparent")
})

test("bridged host tokens and color-scheme win over both fallbacks", () => {
	const css = CORE.baseCss({
		"--dsw-alias-label-primary": "rgb(249,250,251)",
		"--dsw-alias-bg-base": "rgb(21,21,23)",
		"color-scheme": "dark"
	})
	assert.ok(css.includes(":root{color-scheme:dark;"), "host scheme pinned")
	assert.ok(css.includes("--dsw-alias-label-primary:rgb(249,250,251);"), "bridged token emitted")
	assert.ok(!css.includes("--dsw-alias-color-scheme"), "scheme key is not emitted as a custom property")
})

test("card document carries the viewport meta for mobile widths", () => {
	const doc = CORE.buildCardDocument("<p>x</p>", {}, "t1")
	assert.ok(doc.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'))
})

test("isReactComponent accepts function components and React.memo objects", () => {
	const fn = () => null
	const memoized = { $$typeof: Symbol.for("react.memo"), type: fn, compare: null }
	const forwardRef = { $$typeof: Symbol.for("react.forward_ref"), render: fn }
	assert.equal(CORE.isReactComponent(fn), true)
	assert.equal(CORE.isReactComponent(memoized), true)
	assert.equal(CORE.isReactComponent(forwardRef), true)
	assert.equal(CORE.isReactComponent(null), false)
	assert.equal(CORE.isReactComponent(undefined), false)
	assert.equal(CORE.isReactComponent("div"), false)
	assert.equal(CORE.isReactComponent({}), false)
})

/**
 * Boot client.js in a minimal simulated browser host so we test the real
 * factory registration, MarkdownText resolution (including React.memo),
 * effect gating, and toolview seats rather than source string matching.
 */
function bootClientPlugin({ primitives }) {
	const listeners = []
	const registeredSlots = []
	const prevWindow = globalThis.window
	const prevSetTimeout = globalThis.setTimeout
	const prevClearTimeout = globalThis.clearTimeout
	const timers = []

	let loaded = null
	globalThis.window = {
		__ModuleLoader__: {
			load(entry) {
				loaded = entry
			}
		},
		addEventListener(type, fn) {
			listeners.push({ type, fn })
		},
		removeEventListener(type, fn) {
			const idx = listeners.findIndex((item) => item.type === type && item.fn === fn)
			if (idx >= 0) listeners.splice(idx, 1)
		}
	}
	globalThis.setTimeout = (fn, ms) => {
		const id = timers.length + 1
		timers.push({ id, fn, ms, cleared: false })
		return id
	}
	globalThis.clearTimeout = (id) => {
		const entry = timers.find((t) => t.id === id)
		if (entry) entry.cleared = true
	}

	const restore = () => {
		if (prevWindow === undefined) delete globalThis.window
		else globalThis.window = prevWindow
		globalThis.setTimeout = prevSetTimeout
		globalThis.clearTimeout = prevClearTimeout
	}

	try {
		;(0, eval)(source)
		assert.ok(loaded && typeof loaded.factory === "function", "client.js registers factory via __ModuleLoader__")

		// Minimal synchronous React harness: holds hook state slots per render pass.
		let hookValues = []
		let hookCursor = 0
		let pendingEffects = []
		const fakeReact = {
			useId: () => `:r${hookCursor++}:`,
			useRef: (current) => ({ current }),
			createElement(type, props, ...children) {
				return { type, props: props ?? {}, children }
			},
			useState(initial) {
				const slot = hookCursor++
				if (!(slot in hookValues)) {
					hookValues[slot] = typeof initial === "function" ? initial() : initial
				}
				const setState = (next) => {
					hookValues[slot] = typeof next === "function" ? next(hookValues[slot]) : next
				}
				return [hookValues[slot], setState]
			},
			useEffect(effect) {
				pendingEffects.push(effect)
			}
		}

		const plugin = loaded.factory((specifier) => {
			if (specifier === "react") return fakeReact
			if (specifier === "@deepseek-ai/dsh-client-ui-primitives") {
				if (primitives instanceof Error) throw primitives
				return primitives
			}
			throw new Error("unexpected require: " + specifier)
		})

		plugin.apply({
			effect() {},
			slots: {
				inject(_slotName, registerFn) {
					registerFn()
				},
				register(meta, component) {
					registeredSlots.push({ meta, component })
					return () => {}
				}
			}
		})

		const turnTail = registeredSlots.find((entry) => entry.meta.name === "conversation.chat.turnTail")
		assert.ok(turnTail, "turnTail slot registered")

		const renderCard = (props) => {
			hookCursor = 0
			pendingEffects = []
			const tree = turnTail.component(props)
			const effects = pendingEffects.slice()
			return { tree, runEffects: () => effects.map((fn) => fn()) }
		}

		const resetHooks = () => {
			hookValues = []
			hookCursor = 0
			pendingEffects = []
		}

		return { registeredSlots, renderCard, resetHooks, listeners, timers, restore }
	} catch (error) {
		restore()
		throw error
	}
}

test("markdown card renders through React.memo MarkdownText instead of plain-text fallback", async () => {
	const MemoMarkdownText = {
		$$typeof: Symbol.for("react.memo"),
		type: function MarkdownText() { return null },
		compare: null
	}
	const host = bootClientPlugin({ primitives: { MarkdownText: MemoMarkdownText } })
	try {
		const pmr = { kind: "markdown", markdown: "# Heading\n\n**bold**", bytes: 19, version: 1 }
		const props = {
			turn: { turn: 7 },
			pmr: { load: async () => pmr, loadContent: async () => "" }
		}
		// Initial mount triggers load effect
		const first = host.renderCard(props)
		first.runEffects()
		await new Promise((resolve) => setImmediate(resolve))

		// Re-render with loaded markdown payload
		const second = host.renderCard(props)
		second.runEffects()
		assert.equal(second.tree.props["data-pmr-card"], "markdown")
		assert.equal(second.tree.props.style.border, undefined, "no nested card border on final answer")
		assert.equal(second.tree.children.at(-1).props.markdown, pmr.markdown, "footer copies the original Markdown")
		const body = second.tree.children[0]
		assert.equal(body.type, MemoMarkdownText, "renders via React.memo MarkdownText")
		assert.equal(body.props.text, "# Heading\n\n**bold**")
		assert.equal(body.props.textInteractionSource, true)
		assert.ok(body.props.labels && body.props.labels.code && body.props.labels.footnotes)

		// Markdown cards must NOT attach iframe message listeners or 6s watchdog timers
		assert.equal(host.listeners.length, 0, "no window message listener for markdown card")
		assert.equal(host.timers.length, 0, "no 6s watchdog timer for markdown card")
	} finally {
		host.restore()
	}
})

test("markdown card falls back to plain text when ui-primitives is absent", async () => {
	const host = bootClientPlugin({ primitives: new Error("module not found") })
	try {
		const pmr = { kind: "markdown", markdown: "plain text", bytes: 10, version: 1 }
		const props = {
			turn: { turn: 2 },
			pmr: { load: async () => pmr, loadContent: async () => "" }
		}
		host.renderCard(props).runEffects()
		await new Promise((resolve) => setImmediate(resolve))

		const rendered = host.renderCard(props)
		assert.equal(rendered.tree.props["data-pmr-card"], "markdown")
		const body = rendered.tree.children[0]
		assert.equal(body.type, "div")
		assert.equal(body.props.style.whiteSpace, "pre-wrap")
		assert.equal(body.children[0], "plain text")
	} finally {
		host.restore()
	}
})

test("final answer reads synchronously from useProjection without HTTP fetch (cold-session safe)", () => {
	const MemoMarkdownText = {
		$$typeof: Symbol.for("react.memo"),
		type: function MarkdownText() { return null },
		compare: null
	}
	const host = bootClientPlugin({ primitives: { MarkdownText: MemoMarkdownText } })
	try {
		let httpCalls = 0
		const projected = [
			{ turn: 41, callId: "c1", tool: "pmr.markdown", pmr: { kind: "markdown", markdown: "## Restored", bytes: 11, version: 1 } }
		]
		const props = {
			turn: { turn: 41 },
			useProjection: (key, selector) => {
				assert.equal(key, "pmrFinal")
				return typeof selector === "function" ? selector(projected) : projected
			},
			pmr: {
				load: async () => {
					httpCalls += 1
					return null
				},
				loadContent: async () => ""
			}
		}
		const rendered = host.renderCard(props)
		rendered.runEffects()
		assert.equal(httpCalls, 0, "does not hit HTTP /final when projection is present")
		assert.equal(rendered.tree.props["data-pmr-card"], "markdown")
		assert.equal(rendered.tree.children[0].type, MemoMarkdownText)
		assert.equal(rendered.tree.children[0].props.text, "## Restored")
	} finally {
		host.restore()
	}
})

test("footer copies Markdown verbatim and opens the current turn's actual usage details", async (test) => {
	const host = bootClientPlugin({ primitives: {} })
	test.after(host.restore)
	let copied = null
	const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard")
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s) => { copied = s } } })
	test.after(() => { if (previous) Object.defineProperty(navigator, "clipboard", previous); else delete navigator.clipboard })
	const markdown = "# 本轮结论\n\n**原文**"
	const time = Date.UTC(2026, 10, 21, 2, 35)
	const tail = { time, tokenUsage: { totalTokens: 12345, uncachedInputTokens: 10000, outputTokens: 2345, routes: [{ provider: "test", model: "demo" }] } }
	const t = (key, vars) => key === "number.groupSeparator" ? "," : key + Object.values(vars ?? {}).join(" ")
	const nextMarkdown = "# 下一回合，不应从上一张卡复制"
	const transcript = [
		{ turn: 9, pmr: { kind: "markdown", markdown: "superseded version" } },
		{ turn: 9, pmr: { kind: "markdown", markdown } },
		{ turn: 10, pmr: { kind: "markdown", markdown: nextMarkdown } }
	]
	const render = (turn = 9) => {
		const card = host.renderCard({ turn: { turn, data: new Map([["turn-tail", tail]]) }, t, useProjection: (_key, pick) => pick(transcript) })
		if (card.tree === null) return null
		const footer = card.tree.children.at(-1)
		return footer.type(footer.props)
	}
	const row = render()
	const next = render(10)
	assert.equal(render(11), null, "a non-PMR turn mounts no replacement footer")
	await next.children[0].props.onClick()
	assert.equal(copied, nextMarkdown)
	await row.children[0].props.onClick()
	assert.equal(copied, markdown)
	const usage = row.children[2].type(row.children[2].props)
	const [trigger, panel] = usage.children
	assert.equal(trigger.props.popoverTarget, panel.props.id)
	assert.match(trigger.props.style.anchorName, /^--[\w-]+$/, "use a valid CSS anchor, not the raw React ID")
	assert.equal(panel.props.style.positionAnchor, trigger.props.style.anchorName)
	const [otherTrigger, otherPanel] = next.children[2].type(next.children[2].props).children
	assert.notEqual(otherTrigger.props.style.anchorName, trigger.props.style.anchorName)
	assert.equal(otherPanel.props.style.positionAnchor, otherTrigger.props.style.anchorName)
	assert.equal(panel.props.popover, "auto")
	assert.match(JSON.stringify(panel.children), /12,345/)
	assert.match(JSON.stringify(panel.children), /test\/demo/)
	assert.equal(row.children[3].props.dateTime, new Date(time).toISOString())
	delete tail.tokenUsage
	assert.equal(render().children[2], null, "no fabricated zero for historical turns")
})

test("render card auto-expands past 640px with no vertical scrollbar or outer card border", () => {
	const prevDocument = globalThis.document
	globalThis.document = { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => "" }) }, body: {}, documentElement: {} }
	const host = bootClientPlugin({ primitives: {} })
	try {
		const projected = [
			{ turn: 1, callId: "c1", tool: "pmr.render", pmr: { kind: "render", html: "<h1>Tall</h1>", slot: "main", version: 1, title: "Tall", storage: { kind: "inline" } } }
		]
		const props = {
			turn: { turn: 1 },
			useProjection: (_key, selector) => selector(projected),
			pmr: { load: async () => null, loadContent: async () => "" }
		}
		const first = host.renderCard(props)
		first.runEffects()
		assert.equal(first.tree.props["data-pmr-card"], "render")
		assert.equal(first.tree.props.style.border, undefined, "no outer card border")
		const iframe = first.tree.children.find((child) => child && child.type === "iframe")
		assert.ok(iframe, "renders sandboxed iframe")
		assert.equal(iframe.props.scrolling, "no", "disables iframe vertical scrollbar")
		assert.equal(iframe.props.style.overflow, "hidden")
		assert.ok(iframe.props.srcDoc.includes("overflow-y:hidden"), "base document suppresses vertical scrollbar")
		assert.ok(iframe.props.srcDoc.includes("#pmr-root{display:flow-root}"), "root establishes BFC for exact height")

		// Simulate iframe reporting a tall content height > 640px
		const match = iframe.props.srcDoc.match(/__pmrId:"([^"]+)"/)
		assert.ok(match, "srcdoc embeds frameId")
		const frameId = match[1]
		assert.equal(host.listeners.length, 1, "message listener attached for render card")
		host.listeners[0].fn({ data: { __pmrHeight: 1480, __pmrId: frameId } })

		const expanded = host.renderCard(props)
		const expandedIframe = expanded.tree.children.find((child) => child && child.type === "iframe")
		assert.equal(expandedIframe.props.style.height, "1480px", "iframe height is not clamped to 640px")
	} finally {
		host.restore()
		if (prevDocument === undefined) delete globalThis.document
		else globalThis.document = prevDocument
	}
})

test("visual card copy asks its own sandbox for current text instead of copying HTML", async (test) => {
	const oldDoc = globalThis.document
	globalThis.document = { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => "" }) }, body: {}, documentElement: {} }
	test.after(() => { if (oldDoc === undefined) delete globalThis.document; else globalThis.document = oldDoc })
	const host = bootClientPlugin({ primitives: {} })
	test.after(host.restore)
	const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard")
	let copied
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s) => { copied = s } } })
	test.after(() => { if (previous) Object.defineProperty(navigator, "clipboard", previous); else delete navigator.clipboard })
	const pmr = { kind: "render", html: "<canvas></canvas>", title: "Chart" }
	const card = host.renderCard({ turn: { turn: 1 }, t: (k) => k, useProjection: (_, select) => select([{ turn: 1, pmr }]) })
	const frame = card.tree.children.find((c) => c?.type === "iframe")
	const footer = card.tree.children.at(-1)
	let liveText = "December: 42"
	frame.props.ref.current = { contentWindow: { postMessage(command, origin, [port]) {
		assert.equal(command, "pmr:read-copy-text"); assert.equal(origin, "*")
		port.postMessage(liveText); port.close()
	} } }
	const button = footer.type(footer.props).children[0]
	await button.props.onClick(); assert.equal(copied, liveText)
	liveText = ""
	await button.props.onClick(); assert.equal(copied, "Chart")
})

test("tool.call.toolview registers compact rows for preview, render, and markdown", () => {
	const host = bootClientPlugin({ primitives: {} })
	try {
		const toolviews = host.registeredSlots
			.filter((entry) => entry.meta.name === "tool.call.toolview")
			.map((entry) => entry.meta.key)
			.sort()
		assert.deepEqual(toolviews, ["pmr.markdown", "pmr.preview", "pmr.render"])

		const mdRow = host.registeredSlots.find((entry) => entry.meta.key === "pmr.markdown")
		const rendered = mdRow.component({ args: { markdown: "hello world" } })
		assert.equal(rendered.props["data-pmr-toolview"], "markdown")
		assert.ok(rendered.children[0].includes("11 chars"))
	} finally {
		host.restore()
	}
})

test("fetchContent resolves spilled html payload directly from /api/plugins/pmr/content", async () => {
	const prevFetch = globalThis.fetch
	const requested = []
	globalThis.fetch = async (url) => {
		requested.push(url)
		return {
			ok: true,
			status: 200,
			json: async () => ({ found: true, html: "<h1>Spilled</h1>" })
		}
	}
	try {
		const html = await CORE.fetchContent("sess-1", 42)
		assert.equal(html, "<h1>Spilled</h1>")
		assert.equal(requested[0], "/api/plugins/pmr/content?session=sess-1&turn=42")
	} finally {
		globalThis.fetch = prevFetch
	}
})
