/**
 * Model-facing text for the pmr tool family: tool descriptions, the
 * education-gate redirect, and the protocol tutorial served by pmr.getStatus.
 * English only: this text addresses the model, not the user.
 * @module dsh-pmr/guide
 */

/** Shared pointer placed in every gated tool description. */
export const GATE_POINTER =
	"Call pmr.getStatus() (no arguments) before any other pmr tool, once per live session " +
	"(and again if the host restarts or a gated tool asks for it); gated tools refuse until then."

export const GET_STATUS_DESCRIPTION =
	"PMR protocol and capability reader. Returns the final-answer delivery protocol, sandbox runtime " +
	"capabilities and hard boundaries (JS/Canvas/CDN vs CSP/storage/network limits), preview capture " +
	"behavior, pinned dependency presets/session imports and their per-card limit, current settings, and styling tokens. Call this first before other pmr tools."

export const MARKDOWN_DESCRIPTION =
	"Render the final assistant reply as inline markdown in the current local chat UI (equivalent to a normal text reply; no external messaging, network, or file side effects). " +
	"This tool ends the turn: the reply renders inline as the turn's final answer. " +
	"Use it when interactive HTML/CSS/JS adds nothing (short prose answers, plain explanations) " +
	"or when the routed model is text-only. " +
	GATE_POINTER

export const RENDER_DESCRIPTION =
	"Render the final assistant reply as an interactive HTML/CSS/JS card inline in the current local chat UI at full height " +
	"(no internal vertical scrollbar; local chat display only with no external messaging or filesystem side effects). Supports inline <script>, DOM events, SVG, Canvas 2D/WebGL, and managed cdnjs " +
	"libraries inside an isolated sandbox (no fetch/XHR, no local file URLs, no persistent storage). " +
	"Requires a successful pmr.preview of the same HTML and ordered dependencies; omit dependencies to reuse the preview selection. " +
	"Each call appends an immutable version to the slot's version chain and ends the turn. " +
	GATE_POINTER

export const PREVIEW_DESCRIPTION =
	"Render candidate HTML/CSS/JS locally off-screen in the exact reply sandbox before displaying it in the current chat UI (local visual verification only; no external delivery). Captures full-height PNG " +
	"screenshots on both light and dark chat surfaces (up to previewMaxCaptureHeightPx; reports contentHeight, " +
	"capturedHeight, and truncated — read_image BOTH paths and fix layout or contrast problems in either), returns " +
	"diagnostics (explicit console errors, uncaught exceptions/unhandled Promise rejections, failed resources, and actual browser loads for managed dependencies), and registers the content hash that pmr.render " +
	"then verifies. Authored dependency violations are reported together before the browser starts. Fix every diagnostic before rendering. " +
	GATE_POINTER

/** Corrective error thrown by gated tools before education. */
export const gateError = (tool) =>
	`${tool} refused: this session has not read the PMR protocol yet. Call pmr.getStatus() first (no arguments), then retry.`

/**
 * Build the tutorial object returned by pmr.getStatus.
 * @param {object} options
 * @param {boolean} options.vision - routed model accepts image input.
 * @param {object} options.settings - effective config snapshot.
 * @returns {object} value for pmr.getStatus.
 */
export function buildStatusValue({ vision, settings }) {
	const maxCaptureHeight = settings.previewMaxCaptureHeightPx ?? 4096
	const maxFileBytes = settings.maxFileBytes ?? 2097152
	const finalAnswer = vision
		? "Every final reply MUST be delivered through exactly one PMR tool call: pmr.render (interactive HTML/CSS/JS final reply rendered inline in the chat; requires a successful pmr.preview of the exact same content immediately before) or pmr.markdown (plain markdown fallback). The delivery call ends the turn - do not add a closing text message after it. Brief transitional text during the turn is fine. Prefer pmr.render whenever interactivity, charts, diagrams, tables, layout, or visual clarity improve on markdown; fall back to pmr.markdown for short prose or when HTML/JS adds nothing."
		: "The routed model is text-only (no image input), so pmr.preview/pmr.render are unavailable in this session. Deliver every final reply through pmr.markdown. The delivery call ends the turn - do not add a closing text message after it."
	const previewGate =
		"pmr.render requires the same HTML and ordered, integrity-pinned files as the last successful pmr.preview. If you change either, preview again. Omit dependencies in render to reuse that preview's selection."
	const versionChain =
		"Every successful pmr.render appends an immutable version to the slot chain (old versions stay in the session log, nothing is overwritten). Keep the HTML in one working file per artifact (project directory below) and iterate by editing that file with your normal file tools, then preview + render again; the new version derives from the old one."
	const workflow = [
		"1. Call pmr.getStatus once per live session (you are here; re-call if the host restarts and a gated tool asks for it).",
		"2. Draft the reply content. For pmr.render: write HTML/CSS/JS with your file tools to the absolute path " + settings.storageDir + "/<slug>.html, not to the session workspace. Choose a distinct slug for each artifact; reuse it for revisions. For external scripts and styles, use preset ids or pmr.search_cdnjs_lib then pmr.import_cdnjs_lib. Only pass IDs in dependencies; do not write loading tags.",
		"3. Preview: pmr.preview({ path, dependencies?: [id, ...] }) - select only files used by this card (e.g. [\"echarts\"]); inspect diagnostics, check truncated/contentHeight, and read_image BOTH screenshots (screenshot = light surface, screenshotDark = dark surface); fix every error, clipping, or contrast issue in either theme.",
		"4. Deliver: pmr.render({ path, slot?, title? }) - delivers the reply inline at full height and ends the turn.",
		"5. If the user asks for changes: edit the same file, preview again, render a new version.",
		"Calling convention: pmr tool names contain dots. In PTC mode they are SDK bindings inside run_code and MUST be called quoted, e.g. await tools[\"pmr.preview\"]({ path: \"card.html\" }) and await tools[\"pmr.render\"]({ path: \"card.html\" }). Dot access like tools.pmr.preview does NOT work."
	].join("\n")
	const runtime = {
		sandbox:
			"Rendered inside an isolated iframe with sandbox=\"allow-scripts\" (opaque null origin, NO allow-same-origin), flush in the chat flow at full content height with no internal vertical scrollbar.",
		supported: [
			"Full client-side JavaScript: inline <script>, <script type=\"module\">, DOM event listeners (tabs, filters, sliders, sorting, hover tooltips), SVG, Canvas 2D/WebGL, requestAnimationFrame, and ResizeObserver.",
			"Managed classic JS and CSS via dependencies. Inline styles, ordinary images and fonts are allowed, including image/font preloads.",
			"Theme colors in JS/Canvas: read computed CSS variables from document.documentElement, e.g. getComputedStyle(document.documentElement).getPropertyValue('--pmr-accent'). Do NOT rely solely on matchMedia('(prefers-color-scheme: dark)'), because the DSH host theme can differ from the OS preference."
		],
		boundaries: [
			"Authored external scripts, stylesheet links, CSS @import, script/style preloads and modulepreloads are rejected together with draft locations and suggested fixes. Edit the draft and preview again. This static check does not inspect JS at runtime or downloaded libraries.",
			"Each distinct managed JS or CSS file counts once toward dependencies.maxPerCard. This is not an npm/ESM resolver or a limit on transitive requests.",
			"No programmatic data requests (connect-src 'none'): fetch, XMLHttpRequest, WebSocket and EventSource are blocked. Embed datasets inline.",
			"No local or relative file paths (opaque srcdoc origin, base-uri 'none'): './image.png', '/tmp/a.png', or relative script/CSS URLs will fail. Inline assets, use data: URIs, or load from https:.",
			"No persistent browser storage (no allow-same-origin): localStorage, sessionStorage, IndexedDB, and document.cookie throw SecurityError. Interactive state lives in memory only and resets on reload or session switch.",
			"No forms, popups, or nested iframes (form-action 'none', frame-src 'none'): do not use <form> submission, window.open, alert/confirm, or nested <iframe>.",
			"No agent callback bridge: UI interactions stay local in the user's browser and cannot send messages back to the agent or invoke tools.",
			"Size caps: HTML up to maxInlineBytes (" +
				settings.maxInlineBytes +
				" B) is stored inline; larger files up to maxFileBytes (" +
				maxFileBytes +
				" B) spill to storage automatically; files above maxFileBytes are rejected."
		],
		preview:
			"pmr.preview captures full rendered height up to " +
			maxCaptureHeight +
			" CSS px at " +
			settings.cardWidthPx +
			" px width on both light and dark surfaces, and returns { contentHeight, capturedHeight, truncated, consoleErrorCount, uncaughtErrorCount, resourceFailureCount }. Inspect diagnostics.uncaughtErrors for the theme, kind, message, source and 1-based location/stack when available. Counts include both passes; fix errors and re-preview even if previewed is true. Only errors during the preview window can be observed. If truncated is true, content below capturedHeight was NOT visually verified - shorten the layout or preview lower sections separately before delivering."
	}
	const styling = {
		autoInjected:
			"Every pmr.render reply runs inside a PMR base stylesheet on a TRANSPARENT background directly in the chat flow (no outer card frame, no inner vertical scrollbar) - it must look right in both the light and the dark theme. Build on the base instead of replacing it.",
		tokens:
			"Color tokens (auto-adapt to the host theme; use them instead of hardcoded colors): " +
			"--pmr-bg (chat surface), --pmr-bg1 (panel fill), --pmr-bg2 (inset/code fill), " +
			"--pmr-border, --pmr-border-soft, --pmr-hover (interactive hover), " +
			"--pmr-text (primary), --pmr-dim (secondary), --pmr-caption (tertiary), " +
			"--pmr-accent (links/highlights), --pmr-accent-invert (text on accent), " +
			"--pmr-ok, --pmr-warn, --pmr-danger.",
		base:
			"Already styled - do not re-style: h1-h3, p, a, table/th/td (zebra rows), pre/code (with copy button), details/summary, ul/ol, blockquote, hr, img/svg/video/canvas (responsive).",
		classes:
			"Ready-made components: .pmr-card (bordered panel), .pmr-callout with data-kind=ok|warn|danger (left-accent note), .pmr-stat (big number + label), .pmr-chart-frame (chart container).",
		rules: [
			"Never set a background on html/body and never hardcode text or background colors: the reply sits transparently on the chat surface and must stay readable in BOTH themes.",
			"Use var(--pmr-*) for every CSS color (and getComputedStyle on document.documentElement for JS/Canvas colors) so the reply follows the host's light/dark switch automatically.",
			"Never wrap the whole reply in a fixed-height vertically scrollable box (max-height + overflow-y: auto): the reply auto-sizes to its full height in the chat flow just like a normal assistant message.",
			"pmr.preview screenshots the reply on both surfaces; fix contrast, clipping, or diagnostics seen in either image before rendering.",
			"Design for about " + settings.cardWidthPx + " px width and for narrow mobile widths - avoid fixed-width layouts and hover-only affordances."
		],
		starter: [
			"<h2>Section title</h2>",
			"<div class=\"pmr-card\">",
			"  <p>Body text with <b>emphasis</b> and <span style=\"color:var(--pmr-dim)\">secondary text</span>.</p>",
			"</div>",
			"<span class=\"pmr-stat\"><b>42</b><span>items matched</span></span>",
			"<div class=\"pmr-callout\" data-kind=\"warn\">One cluster needs attention.</div>"
		].join("\n")
	}
	return {
		protocol: { finalAnswer, previewGate, versionChain, workflow },
		settings: {
			storageDir: settings.storageDir,
			maxInlineBytes: settings.maxInlineBytes,
			maxFileBytes,
			maxMarkdownBytes: settings.maxMarkdownBytes,
			cdnRecommended: settings.cdnRecommended,
			cardWidthPx: settings.cardWidthPx,
			previewMaxCaptureHeightPx: maxCaptureHeight
		},
		capabilities: {
			vision,
			previewAvailable: vision,
			renderAvailable: vision,
			javascript: vision,
			externalCdn: vision,
			networkFetch: false,
			localAssets: false,
			persistentStorage: false,
			formsAndNavigation: false,
			agentBridge: false
		},
		runtime,
		styling,
		components: ["table", "card", "code", "callout", "chart-frame", "stat", "details"]
	}
}
