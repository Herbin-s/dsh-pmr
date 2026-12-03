/**
 * dsh-pmr browser half: the turnTail final-answer card.
 *
 * One list occupant on conversation.chat.turnTail. For each closed turn it
 * asks the host route for the turn's latest PMR delivery; markdown deliveries
 * render as a text card, render deliveries as a sandboxed iframe (allow-scripts
 * only, no same-origin) carrying the PMR design-system base document.
 *
 * Structure: __PMR_CORE__ holds the pure document builders and is exposed on
 * window AND globalThis before any loader interaction, so the Bun test
 * harness can evaluate this file headlessly. Module-loader discipline: React
 * comes from the factory's require; require does not exist at render time.
 * @module dsh-pmr/client
 */

(function () {
	"use strict"

	var ROUTE = "/api/plugins/pmr/final"

	// The native action row is not exported. Mirror its geometry and theme tokens
	// under PMR-owned selectors; never depend on the host build's hashed classes.
	var FOOTER_CSS = [
		// Only replace the host's *direct* closing row once this turn actually has PMR actions.
		"[data-turn-tail]:has([data-pmr-card] > [data-pmr-footer]) > [data-clock=end]{display:none}",
		// Keep the invisible row hit-testable, but only across its own controls.
		"@media (hover: hover){",
		".pmr-footer{opacity:0;transition:opacity 80ms ease}",
		".pmr-footer:hover,.pmr-footer:has(:focus-visible,.pmr-usage[aria-expanded=true]){opacity:1}",
		"}",
		".pmr-footer{display:flex;width:fit-content;max-width:100%;align-items:center;gap:4px;height:calc(28px + var(--dsh-content-font-delta,0px));margin:16px 0 0 -6px;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);font-variant-numeric:tabular-nums}",
		".pmr-footer button{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:0;height:100%;padding:6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap}",
		".pmr-footer button:first-of-type{width:calc(28px + var(--dsh-content-font-delta,0px))}.pmr-footer button svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px));flex:none}",
		".pmr-footer button.pmr-usage{padding:6px}.pmr-footer .pmr-usage svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}.pmr-footer time{margin-inline-start:4px;white-space:nowrap}",
		".pmr-footer button:hover,.pmr-footer button:focus-visible,.pmr-footer .pmr-usage[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
		".pmr-usage-panel{box-sizing:border-box;position:fixed;inset:0;width:max-content;min-width:min(300px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));height:fit-content;max-height:calc(100dvh - 24px);overflow:auto;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1));backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px}",
		"@supports (bottom:anchor(top)){.pmr-usage-panel{inset:12px 12px calc(anchor(top) + 8px) anchor(left);align-self:end;justify-self:start;margin:0;position-try-fallbacks:--pmr-usage-edge,flip-block,--pmr-usage-edge flip-block,--pmr-usage-viewport}}",
		"@position-try --pmr-usage-edge{left:12px;justify-self:end}",
		"@position-try --pmr-usage-viewport{inset:12px;align-self:center;justify-self:center}",
		".pmr-usage-panel header{display:flex;justify-content:space-between;gap:16px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-weight:500;color:var(--dsw-alias-label-primary)}.pmr-usage-panel dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 16px;margin:10px 0 0}.pmr-usage-panel dt{color:var(--dsw-alias-label-tertiary)}.pmr-usage-panel dd{margin:0;text-align:right;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
		"@media(max-width:480px){.pmr-footer .pmr-usage .pmr-usage-label{display:none}.pmr-footer button.pmr-usage{padding:6px}}",
	].join("\n")

	function readFrameText(frame) {
		return new Promise(function (resolve, reject) {
			if (!frame) return reject(new Error("Card is not ready"))
			var channel = new MessageChannel()
			var timer = setTimeout(function () { channel.port1.close(); reject(new Error("Card did not respond")) }, 2000)
			channel.port1.onmessage = function (event) {
				clearTimeout(timer); channel.port1.close()
				if (typeof event.data === "string") resolve(event.data)
				else reject(new Error("Invalid card text"))
			}
			frame.postMessage("pmr:read-copy-text", "*", [channel.port2])
		})
	}

	async function copyCardText(markdown, frame, fallback) {
		if (typeof markdown === "string") return navigator.clipboard.writeText(markdown)
		var read = function () { return readFrameText(frame).then(function (s) {
			var text = s.trim() || fallback
			if (!text) throw new Error("No copyable card text")
			return text
		}) }
		// Begin the write during the click. WebKit consumes user activation before an iframe round-trip completes.
		if (typeof ClipboardItem === "function" && navigator.clipboard.write) {
			return navigator.clipboard.write([new ClipboardItem({ "text/plain": read().then(function (s) { return new Blob([s], { type: "text/plain" }) }) })])
		}
		return navigator.clipboard.writeText(await read())
	}

	// Runs only inside the opaque-origin card, in response to a parent copy click.
	function reportCopyText(event) {
		if (event.source !== parent || event.data !== "pmr:read-copy-text" || !event.ports[0]) return
		var root = document.getElementById("pmr-root")
		var target = root.querySelector("[data-pmr-copy]") || root
		root.classList.add("pmr-reading-copy")
		try {
			var text = (target.innerText || "").trim() || target.getAttribute("aria-label") || ""
			if (!text.trim()) text = Array.from(target.querySelectorAll("canvas[aria-label],svg[aria-label],img[alt],svg title")).map(function (el) {
				return el.getAttribute("aria-label") || el.getAttribute("alt") || el.textContent
			}).filter(Boolean).join("\n")
			event.ports[0].postMessage(text)
		} finally { root.classList.remove("pmr-reading-copy"); event.ports[0].close() }
	}

	/**
	 * Curated design tokens bridged from the host app into the card iframe.
	 * DSH defines the --dsw-alias-* palette on <body> (light defaults, dark
	 * overrides under body[data-ds-dark-theme]); the resolved color-scheme
	 * lives on <html> (set inline by the theme presenter). Both are collected
	 * so the card follows the host theme exactly, with a faithful fallback
	 * palette below for hosts that expose none of these tokens.
	 */
	var TOKEN_NAMES = [
		"--dsw-alias-bg-base",
		"--dsw-alias-bg-layer-1",
		"--dsw-alias-bg-layer-2",
		"--dsw-alias-border-l1",
		"--dsw-alias-border-l2",
		"--dsw-alias-label-primary",
		"--dsw-alias-label-secondary",
		"--dsw-alias-label-tertiary",
		"--dsw-alias-link",
		"--dsw-alias-interactive-bg-hover",
		"--dsw-alias-markdown-code-block",
		"--dsw-alias-state-success-primary",
		"--dsw-alias-state-warn-primary",
		"--dsh-content-font-size",
		"--dsh-content-font-delta"
	]

	/**
	 * Fallback palette mirroring DSH's light/dark alias values (sampled from
	 * ui-theme design-platform.css), applied via prefers-color-scheme when
	 * host tokens are unavailable - headless preview, foreign hosts.
	 */
	var PALETTES = {
		light: {
			bg: "#ffffff",
			bg1: "#ffffff",
			bg2: "#f9fafb",
			border: "rgba(0,0,0,0.10)",
			"border-soft": "rgba(0,0,0,0.04)",
			hover: "rgba(38,49,72,0.06)",
			text: "#0f1115",
			dim: "#61666b",
			caption: "#81858c",
			accent: "#4176e6",
			"accent-invert": "#ffffff",
			ok: "#22c55e",
			warn: "#f59e0b",
			danger: "#ef4444"
		},
		dark: {
			bg: "#151517",
			bg1: "#232324",
			bg2: "#1b1b1c",
			border: "rgba(255,255,255,0.12)",
			"border-soft": "rgba(255,255,255,0.06)",
			hover: "rgba(255,255,255,0.08)",
			text: "#f9fafb",
			dim: "#cfd3d6",
			caption: "#979da6",
			accent: "#7aaaff",
			"accent-invert": "#0f1115",
			ok: "#22c55e",
			warn: "#f59e0b",
			danger: "#f25a5a"
		}
	}

	var CORE = {
		TOKEN_NAMES: TOKEN_NAMES,
		PALETTES: PALETTES,

		CSP:
			"default-src 'none'; " +
			"script-src 'unsafe-inline' 'unsafe-eval' blob: https:; " +
			"style-src 'unsafe-inline' https:; " +
			"img-src data: blob: https:; font-src data: https:; " +
			"connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",

		/**
		 * Check whether a value is a valid React component type: a plain function
		 * component OR an exotic component object such as React.memo / forwardRef
		 * (whose typeof is "object" with a $$typeof tag).
		 */
		isReactComponent: function (candidate) {
			if (typeof candidate === "function") return true
			return candidate !== null && typeof candidate === "object" && candidate.$$typeof != null
		},

		/**
		 * Read the curated tokens from a document: the --dsw-alias-* palette
		 * from <body> (where DSH defines it - custom properties do not inherit
		 * up to <html>, so reading the root element always came back empty)
		 * plus the resolved color-scheme from <html>.
		 */
		collectThemeTokens: function (doc) {
			var tokens = {}
			try {
				var bodyStyle = doc.defaultView.getComputedStyle(doc.body)
				for (var i = 0; i < TOKEN_NAMES.length; i += 1) {
					var value = bodyStyle.getPropertyValue(TOKEN_NAMES[i]).trim()
					if (value.length > 0) tokens[TOKEN_NAMES[i]] = value
				}
			} catch (_) {
				/* headless harness: empty token set falls back to the palette */
			}
			try {
				var scheme = doc.defaultView.getComputedStyle(doc.documentElement).getPropertyValue("color-scheme").trim()
				if (scheme.length > 0 && scheme !== "normal") tokens["color-scheme"] = scheme
			} catch (_) {
				/* headless harness */
			}
			return tokens
		},

		/**
		 * The --pmr-* declarations for one fallback palette. Every token
		 * prefers the bridged --dsw-alias-* value, which is only defined when
		 * the host supplied it: a bridged card ignores prefers-color-scheme
		 * and follows the host theme; an unbridged card switches with the OS.
		 */
		pmrVars: function (palette) {
			return (
				"--pmr-bg:var(--dsw-alias-bg-base," + palette.bg + ");" +
				"--pmr-bg1:var(--dsw-alias-bg-layer-1," + palette.bg1 + ");" +
				"--pmr-bg2:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-2," + palette.bg2 + "));" +
				"--pmr-border:var(--dsw-alias-border-l2," + palette.border + ");" +
				"--pmr-border-soft:var(--dsw-alias-border-l1," + palette["border-soft"] + ");" +
				"--pmr-hover:var(--dsw-alias-interactive-bg-hover," + palette.hover + ");" +
				"--pmr-text:var(--dsw-alias-label-primary," + palette.text + ");" +
				"--pmr-dim:var(--dsw-alias-label-secondary," + palette.dim + ");" +
				"--pmr-caption:var(--dsw-alias-label-tertiary," + palette.caption + ");" +
				"--pmr-accent:var(--dsw-alias-link," + palette.accent + ");" +
				"--pmr-accent-invert:" + palette["accent-invert"] + ";" +
				"--pmr-ok:var(--dsw-alias-state-success-primary," + palette.ok + ");" +
				"--pmr-warn:var(--dsw-alias-state-warn-primary," + palette.warn + ");" +
				"--pmr-danger:" + palette.danger + ";"
			)
		},

		/** The PMR design-system base stylesheet (tokens + component classes). */
		baseCss: function (tokens) {
			var source = tokens ?? {}
			var scheme = typeof source["color-scheme"] === "string" && source["color-scheme"].length > 0
				? source["color-scheme"]
				: "light dark"
			var bridged = Object.keys(source)
				.filter(function (name) { return name.indexOf("--") === 0 })
				.map(function (name) { return name + ":" + source[name] + ";" })
				.join("")
			return (
				":root{color-scheme:" + scheme + ";" + bridged + CORE.pmrVars(PALETTES.light) + "}" +
				"@media (prefers-color-scheme: dark){:root{" + CORE.pmrVars(PALETTES.dark) + "}}" +
				"*{box-sizing:border-box}" +
				"html,body{margin:0;padding:0;background:transparent;overflow-y:hidden;overflow-x:auto}" +
				"body.pmr{color:var(--pmr-text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB',sans-serif;font-size:var(--dsh-content-font-size,14px);line-height:calc(24px + var(--dsh-content-font-delta,0px));padding:0;overflow-y:hidden;overflow-x:auto}" +
				"#pmr-root{display:flow-root}" +
				"#pmr-root>:first-child{margin-top:0}" +
				"#pmr-root>:last-child{margin-bottom:0}" +
				"h1{font-size:20px;margin:14px 0 8px;line-height:1.35}" +
				"h2{font-size:17px;margin:14px 0 6px}" +
				"h3{font-size:15px;margin:12px 0 6px}" +
				"p{margin:8px 0}" +
				"a{color:var(--pmr-accent);text-decoration:none}" +
				"a:hover{text-decoration:underline}" +
				"hr{border:0;border-top:1px solid var(--pmr-border);margin:14px 0}" +
				"table{border-collapse:collapse;width:100%;margin:10px 0;font-size:13px}" +
				"th,td{border:1px solid var(--pmr-border);padding:6px 10px;text-align:left;vertical-align:top}" +
				"th{background:var(--pmr-bg1);font-weight:600;white-space:nowrap}" +
				"tbody tr:nth-child(even){background:var(--pmr-bg1)}" +
				".pmr-card{border:1px solid var(--pmr-border);border-radius:10px;background:var(--pmr-bg1);padding:12px 14px;margin:10px 0}" +
				".pmr-callout{border-left:3px solid var(--pmr-accent);background:var(--pmr-bg1);border-radius:0 8px 8px 0;padding:10px 14px;margin:10px 0}" +
				".pmr-callout[data-kind=warn]{border-color:var(--pmr-warn)}" +
				".pmr-callout[data-kind=danger],.pmr-callout[data-kind=error]{border-color:var(--pmr-danger)}" +
				".pmr-callout[data-kind=ok],.pmr-callout[data-kind=success]{border-color:var(--pmr-ok)}" +
				".pmr-stat{display:inline-flex;flex-direction:column;border:1px solid var(--pmr-border);border-radius:10px;padding:10px 16px;margin:4px 8px 4px 0;background:var(--pmr-bg1)}" +
				".pmr-stat b{font-size:22px;line-height:1.2}" +
				".pmr-stat span{font-size:12px;color:var(--pmr-dim)}" +
				".pmr-chart-frame{border:1px solid var(--pmr-border);border-radius:10px;padding:8px;margin:10px 0;background:var(--pmr-bg1)}" +
				"pre{background:var(--pmr-bg2);border:1px solid var(--pmr-border);border-radius:8px;padding:10px 12px;overflow:auto;font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;position:relative}" +
				"code{font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}" +
				"pre code{background:none;border:none;padding:0}" +
				":not(pre)>code{background:var(--pmr-bg2);border-radius:5px;padding:1px 5px}" +
				"details{border:1px solid var(--pmr-border);border-radius:8px;margin:8px 0;background:var(--pmr-bg1)}" +
				"details summary{cursor:pointer;padding:8px 12px;font-weight:600;list-style:none}" +
				"details summary::-webkit-details-marker{display:none}" +
				"details summary::before{content:'\\25B8 ';color:var(--pmr-dim)}" +
				"details[open] summary::before{content:'\\25BE '}" +
				"details>*:not(summary){padding:0 12px 10px}" +
				"ul,ol{padding-left:22px;margin:8px 0}" +
				"blockquote{border-left:3px solid var(--pmr-border);margin:8px 0;padding:2px 12px;color:var(--pmr-dim)}" +
				"img,svg,video,canvas{max-width:100%;height:auto}" +
				".pmr-copy{position:absolute;top:6px;right:6px;border:1px solid var(--pmr-border);background:var(--pmr-bg);color:var(--pmr-dim);border-radius:6px;font-size:11px;padding:2px 8px;cursor:pointer;opacity:0;transition:opacity .12s}" +
				"pre:hover .pmr-copy,pre:focus-within .pmr-copy{opacity:1}.pmr-reading-copy .pmr-copy{display:none!important}"
			)
		},

		/**
		 * Wrap one agent HTML fragment into the full sandbox card document.
		 * @param {string} fragment - agent-authored HTML (trusted only inside the sandbox).
		 * @param {object} tokens - host theme tokens from collectThemeTokens.
		 * @param {string} frameId - unique id for height reporting postMessages.
		 * @returns {string} complete document for iframe srcdoc.
		 */
		buildCardDocument: function (fragment, tokens, frameId) {
			var safeId = String(frameId).replace(/[^A-Za-z0-9_-]/g, "")
			return (
				"<!doctype html><html><head><meta charset=\"utf-8\">" +
			"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
				'<meta http-equiv="Content-Security-Policy" content="' + CORE.CSP + '">' +
				"<style>" + CORE.baseCss(tokens) + "</style>" +
				"</head><body class=\"pmr\"><div id=\"pmr-root\">" +
				(typeof fragment === "string" ? fragment : "") +
				"</div><script>(function(){" +
				"var root=document.getElementById(\"pmr-root\"),last=0;" +
				'addEventListener("message",' + reportCopyText.toString() + ");" +
				"function measure(){if(!root)return Math.ceil(document.body.scrollHeight);var r=root.getBoundingClientRect();return Math.ceil(Math.max(r.height,root.scrollHeight))}" +
				"function post(){var h=measure();if(h>0&&h!==last){last=h;try{parent.postMessage({__pmrHeight:h,__pmrId:\"" + safeId + "\"},\"*\")}catch(_){}}}" +
				"if(typeof ResizeObserver!==\"undefined\"&&root){new ResizeObserver(post).observe(root)}else{setInterval(post,800)}" +
				"if(typeof MutationObserver!==\"undefined\"&&root){new MutationObserver(post).observe(root,{childList:true,subtree:true,attributes:true})}" +
				"if(document.fonts&&document.fonts.ready){document.fonts.ready.then(post)}" +
				"addEventListener(\"load\",post);addEventListener(\"resize\",post);post();setTimeout(post,60);setTimeout(post,300);setTimeout(post,1000);" +
				"var pres=document.querySelectorAll(\"pre\");for(var i=0;i<pres.length;i++){(function(pre){var b=document.createElement(\"button\");b.className=\"pmr-copy\";b.type=\"button\";b.textContent=\"Copy\";b.addEventListener(\"click\",function(){var t=pre.innerText;try{navigator.clipboard.writeText(t)}catch(_){}b.textContent=\"Copied\";setTimeout(function(){b.textContent=\"Copy\"},1200)});pre.appendChild(b)})(pres[i])}" +
				"})()</script></body></html>"
			)
		}
	}

	if (typeof window === "object" && window !== null) window.__PMR_CORE__ = CORE
	if (typeof globalThis === "object" && globalThis !== null) globalThis.__PMR_CORE__ = CORE

	function fetchJson(path, sessionId, turn, signal) {
		var params = new URLSearchParams({ session: String(sessionId), turn: String(turn) })
		return fetch(path + "?" + params.toString(), { signal })
			.then(function (response) {
				if (!response.ok) throw new Error("pmr route HTTP " + String(response.status))
				return response.json()
			})
	}

	function fetchFrom(path, sessionId, turn, signal) {
		return fetchJson(path, sessionId, turn, signal)
			.then(function (payload) {
				if (payload === null || typeof payload !== "object") throw new Error("pmr route malformed payload")
				if (payload.found !== true) return null
				var pmr = payload.pmr
				if (pmr === null || typeof pmr !== "object" || typeof pmr.kind !== "string") return null
				return pmr
			})
	}

	function fetchContent(sessionId, turn, signal) {
		return fetchJson("/api/plugins/pmr/content", sessionId, turn, signal)
			.then(function (payload) {
				if (payload === null || typeof payload !== "object" || payload.found !== true || typeof payload.html !== "string") {
					throw new Error("pmr content unavailable")
				}
				return payload.html
			})
	}

	CORE.fetchFrom = fetchFrom
	CORE.fetchContent = fetchContent

	if (typeof window !== "object" || window === null || typeof window.__ModuleLoader__ !== "object" || window.__ModuleLoader__ === null) {
		console.warn("[dsh-pmr] module loader missing; client half not registered")
		return
	}

	window.__ModuleLoader__.load({
		id: "dsh-pmr",
		factory: function (require) {
			var React = require("react")
			var h = React.createElement
			var useState = React.useState
			var useEffect = React.useEffect

			// The GUI's own markdown renderer comes from the platform module
			// table (PLATFORM_MODULES baseline), so the PMR markdown card uses
			// the exact same typography, code fences, KaTeX, and theme styling
			// as assistant messages. Note: MarkdownText is wrapped in React.memo,
			// whose typeof is "object" (with $$typeof), not "function". Falls back
			// to pre-wrap text when the module is unavailable (foreign hosts).
			var MarkdownText = null
			try {
				var primitives = require("@deepseek-ai/dsh-client-ui-primitives")
				var candidate = primitives !== null && typeof primitives === "object" ? primitives.MarkdownText : null
				if (CORE.isReactComponent(candidate)) {
					MarkdownText = candidate
				} else {
					console.warn("[dsh-pmr] MarkdownText unavailable on ui-primitives; falling back to plain text")
				}
			} catch (error) {
				console.warn("[dsh-pmr] ui-primitives require failed; falling back to plain text:", error && error.message)
			}
			var mdLabels = (function () {
				var lang = typeof navigator === "object" && typeof navigator.language === "string" ? navigator.language : "en"
				var zh = lang.indexOf("zh") === 0
				return {
					code: {
						copyLabel: zh ? "复制" : "Copy",
						copiedLabel: zh ? "已复制" : "Copied",
						toolbarLabels: {
							codeLabel: zh ? "代码" : "Code",
							wrapLabel: zh ? "自动换行" : "Wrap",
							unwrapLabel: zh ? "取消换行" : "Unwrap"
						}
					},
					footnotes: zh ? "脚注" : "Footnotes"
				}
			})()

			function compactTokens(value, t) {
				if (value < 1000) return String(value)
				var millions = value >= 1000000
				var n = value / (millions ? 1000000 : 1000)
				return t(millions ? "number.million" : "number.thousand", { value: n >= 100 ? Math.round(n) : Math.round(n * 10) / 10 })
			}

			function footerClock(time, t) {
				var date = new Date(time), now = new Date()
				var clock = [date.getHours(), date.getMinutes()].map(function (n) { return String(n).padStart(2, "0") }).join(":")
				if (date.toDateString() === now.toDateString()) return clock
				var y = date.getFullYear(), m = date.getMonth() + 1, d = date.getDate()
				return t(y === now.getFullYear() ? "clock.md" : "clock.ymd", { y: y, m: m, d: d }) + " " + clock
			}

			function footerIcon(name, fallback) {
				var icon = primitives && primitives[name]
				return CORE.isReactComponent(icon) ? h(icon, { "aria-hidden": true }) : h("span", { "aria-hidden": true }, fallback)
			}

			function UsageButton({ usage, t }) {
				var id = React.useId(), open = useState(false)
				// popoverTarget handles activation; CSS placement needs an explicit anchor for this turn.
				var anchor = "--pmr-usage-" + id.replace(/[^\w-]/g, "")
				var label = t("message.turnUsage.consumed", { total: t("message.turnUsage.count", { count: compactTokens(usage.totalTokens, t) }) })
				var count = function (n) { return t("message.turnUsage.count", { count: String(n).replace(/\B(?=(\d{3})+(?!\d))/g, t("number.groupSeparator")) }) }
				var rows = [], row = function (key, value) {
					rows.push(h("dt", { key: key }, t("message.turnUsage." + key)), h("dd", { key: key + "-v" }, value))
				}
				if (usage.routes?.length) row("model", usage.routes.map(function (r) { return r.provider + "/" + r.model }).join(", "))
				for (var [key, n] of [["input", usage.uncachedInputTokens], ["cacheRead", usage.cacheReadTokens], ["cacheWrite", usage.cacheWriteTokens], ["output", usage.outputTokens]]) {
					if (Number.isFinite(n)) row(key, count(n) + (key === "output" && Number.isFinite(usage.reasoningTokens) ? t("message.turnUsage.reasoning", { tokens: count(usage.reasoningTokens) }) : ""))
				}
				return h(React.Fragment, null,
					h("button", { type: "button", className: "pmr-usage", style: { anchorName: anchor }, popoverTarget: id, "aria-controls": id, "aria-haspopup": "dialog", "aria-expanded": open[0], "aria-label": label, title: t("message.turnUsage.title") },
						footerIcon("IconDatabaseOutlineRegular", "ⓘ"), h("span", { className: "pmr-usage-label" }, label)),
					h("div", { id: id, popover: "auto", style: { positionAnchor: anchor }, role: "dialog", className: "pmr-usage-panel", "aria-label": t("message.turnUsage.title"), onToggle: function (e) { open[1](e.currentTarget.matches(":popover-open")) } },
						h("header", null, t("message.turnUsage.title"), h("span", null, count(usage.totalTokens))), h("dl", null, rows)))
			}

			function CardFooter({ turn, t, markdown, frameRef, fallback }) {
				var result = useState("copy"), label = t(result[0])
				useEffect(function () {
					if (result[0] === "copy") return
					var timer = setTimeout(function () { result[1]("copy") }, 1800)
					return function () { clearTimeout(timer) }
				}, [result[0]])
				var tail = turn?.data?.get("turn-tail"), time = tail?.time ?? turn?.end?.time
				return h("div", { className: "pmr-footer", "data-pmr-footer": true },
					h("button", { type: "button", title: label, "aria-label": label, onClick: async function () {
						try { await copyCardText(markdown, frameRef?.current?.contentWindow, fallback); result[1]("copied") }
						catch (_) { result[1]("copy.failed") }
					} }, result[0] === "copied" ? footerIcon("IconCheckOutlineRegular", "✓") : footerIcon("IconCopyOutlineRegular", "⧉")),
					result[0] === "copy.failed" ? h("span", { role: "status" }, label) : null,
					Number.isFinite(tail?.tokenUsage?.totalTokens) ? h(UsageButton, { usage: tail.tokenUsage, t: t }) : null,
					Number.isFinite(time) ? h("time", { dateTime: new Date(time).toISOString(), title: new Date(time).toLocaleString() }, footerClock(time, t)) : null)
			}

			function PmrFinalCard(props) {
				var state = useState({ status: "idle" })
				var current = state[0]
				var setState = state[1]
				var load = props.pmr && typeof props.pmr.load === "function" ? props.pmr.load : null
				var loadContent = props.pmr && typeof props.pmr.loadContent === "function" ? props.pmr.loadContent : null
				var turnNumber = props.turn && typeof props.turn.turn === "number" ? props.turn.turn : null
				// Primary source: DSH's wire session projection (works synchronously
				// across live sessions, cold/historical sessions after restarts, and
				// subagents). Falls back to the HTTP /final route when unavailable.
				var projectedRecord = typeof props.useProjection === "function"
					? props.useProjection("pmrFinal", function (results) {
						if (!Array.isArray(results)) return undefined
						if (turnNumber === null) return null
						for (var i = results.length - 1; i >= 0; i -= 1) {
							var entry = results[i]
							if (
								entry !== null &&
								typeof entry === "object" &&
								Number(entry.turn) === turnNumber &&
								entry.pmr !== null &&
								typeof entry.pmr === "object" &&
								(entry.pmr.kind === "markdown" || entry.pmr.kind === "render")
							) {
								return entry
							}
						}
						return null
					})
					: undefined
				var hasProjection = projectedRecord !== undefined
				var heightState = useState(120)
				var height = heightState[0]
				var setHeight = heightState[1]
				var idState = useState(function () { return "pmrf" + Math.random().toString(36).slice(2, 10) })
				var frameId = idState[0]
				var frameRef = React.useRef(null)
				var aliveState = useState({ loaded: false, reported: false })
				var alive = aliveState[0]
				var setAlive = aliveState[1]
				var contentState = useState({ status: "idle", html: null })
				var spilled = contentState[0]
				var setSpilled = contentState[1]

				var resolvedPmr = hasProjection
					? (projectedRecord === null ? null : projectedRecord.pmr)
					: (current.status === "ready" ? current.pmr : null)
				var isRenderCard = resolvedPmr !== null && resolvedPmr.kind === "render"

				useEffect(
					function () {
						if (hasProjection || load === null || turnNumber === null) return undefined
						var controller = typeof AbortController === "function" ? new AbortController() : null
						var signal = controller !== null ? controller.signal : undefined
						setState({ status: "loading" })
						setSpilled({ status: "idle", html: null })
						Promise.resolve()
							.then(function () { return load(turnNumber, signal) })
							.then(
								function (pmr) { setState({ status: "ready", pmr: pmr }) },
								function (error) {
									if (signal && signal.aborted) return
									console.warn("[dsh-pmr] card fetch failed:", error && error.message)
									setState({ status: "error", error: error })
								}
							)
						return function () {
							if (controller !== null) controller.abort()
						}
					},
					[hasProjection, load, turnNumber]
				)

				useEffect(function () {
					if (!isRenderCard) return undefined
					function onMessage(event) {
						var data = event.data
						if (data !== null && typeof data === "object" && typeof data.__pmrHeight === "number" && !Number.isNaN(data.__pmrHeight) && typeof data.__pmrId === "string" && data.__pmrId === frameId) {
							// Auto-size to full content height so the coded final answer
							// flows inline in the chat without an inner vertical scrollbar.
							var next = Math.max(24, Math.min(Math.ceil(data.__pmrHeight) || 120, 20000))
							setHeight(next)
							setAlive(function () { return { loaded: true, reported: true } })
						}
					}
					window.addEventListener("message", onMessage)
					return function () { window.removeEventListener("message", onMessage) }
				}, [frameId, isRenderCard])

				// Sandbox watchdog: a load event proves the srcdoc document
				// painted; a height message proves its scripts ran. Neither
				// within 6s surfaces a visible diagnosis instead of a silent
				// blank card (seen on some WebKit clients). Only active for
				// iframe render cards.
				useEffect(function () {
					if (!isRenderCard || alive.reported === true) return undefined
					var timer = setTimeout(function () {
						setAlive(function (prev) {
							if (prev.reported === true) return prev
							return prev.loaded === true
								? { loaded: true, reported: false, silent: true }
								: { loaded: false, reported: false, dead: true }
						})
					}, 6000)
					return function () { clearTimeout(timer) }
				}, [isRenderCard, alive.reported, alive.loaded])

				useEffect(
					function () {
						if (resolvedPmr === null || resolvedPmr.kind !== "render" || typeof resolvedPmr.html === "string") return undefined
						if (typeof loadContent !== "function" || turnNumber === null) return undefined
						var controller = typeof AbortController === "function" ? new AbortController() : null
						var signal = controller !== null ? controller.signal : undefined
						setSpilled({ status: "loading", html: null })
						Promise.resolve()
							.then(function () { return loadContent(turnNumber, signal) })
							.then(
								function (html) { setSpilled({ status: "ready", html: html }) },
								function (error) {
									if (signal && signal.aborted) return
									console.warn("[dsh-pmr] spilled content fetch failed:", error && error.message)
									setSpilled({ status: "error", html: null })
								}
							)
						return function () {
							if (controller !== null) controller.abort()
						}
					},
					[resolvedPmr, loadContent, turnNumber]
				)

				if (resolvedPmr === null) return null
				var pmr = resolvedPmr

				if (pmr.kind === "markdown") {
					return h(
						"div",
						{
							"data-pmr-card": "markdown",
							style: {
								display: "flex",
								flexDirection: "column",
								fontSize: "var(--dsh-content-font-size, 14px)",
								lineHeight: "calc(24px + var(--dsh-content-font-delta, 0px))",
								color: "var(--dsw-alias-label-primary)"
							}
						},
						MarkdownText !== null
							? h(MarkdownText, {
									text: typeof pmr.markdown === "string" ? pmr.markdown : "",
									labels: mdLabels,
									textInteractionSource: true
								})
							: h(
								"div",
								{ style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 } },
								typeof pmr.markdown === "string" ? pmr.markdown : ""
							),
						h(CardFooter, { turn: props.turn, t: props.t, markdown: pmr.markdown })
					)
				}

				if (pmr.kind === "render") {
					var versionLabel = typeof pmr.version === "number" ? " · v" + String(pmr.version) : ""
					var caption = (typeof pmr.title === "string" && pmr.title.length > 0 ? pmr.title : "rendered answer") + versionLabel
					if (typeof pmr.html !== "string" && spilled.status !== "ready" && spilled.status !== "error") {
						return h(
							"div",
							{ "data-pmr-card": "render", style: { fontSize: 12, opacity: 0.7 } },
							"PMR · " + caption + " · resolving spilled content..."
						)
					}
					var html = typeof pmr.html === "string" ? pmr.html : spilled.html
					if (html === null) {
						return h(
							"div",
							{ "data-pmr-card": "render", style: { fontSize: 12, opacity: 0.7 } },
							"PMR · " + caption + " · content unavailable (spill locator: " + String(pmr.storage?.retrievalHint ?? pmr.storage?.locator ?? "?") + ")"
						)
					}
					var doc = CORE.buildCardDocument(html, CORE.collectThemeTokens(document), frameId)
					return h(
						"div",
						{
							"data-pmr-card": "render",
							style: {
								width: "100%"
							}
						},
						alive.dead === true
							? h("div", { style: { fontSize: 11, opacity: 0.6, paddingBottom: 4 } },
								"PMR · the reply sandbox did not finish loading on this client - if the area below is blank, tell the agent.")
							: alive.silent === true
								? h("div", { style: { fontSize: 11, opacity: 0.6, paddingBottom: 4 } },
									"PMR · reply loaded but its scripts are silent; dynamic parts may be missing.")
								: null,
						h("iframe", {
							ref: frameRef,
							title: caption,
							srcDoc: doc,
							sandbox: "allow-scripts",
							scrolling: "no",
							onLoad: function () { setAlive(function (prev) { return { loaded: true, reported: prev.reported } }) },
							style: {
								width: "100%",
								height: String(height) + "px",
								border: "none",
								display: "block",
								background: "transparent",
								overflow: "hidden"
							}
						}),
						h(CardFooter, { turn: props.turn, t: props.t, frameRef: frameRef, fallback: pmr.title })
					)
				}

				return null
			}

			function readArgs(props) {
				try {
					if (typeof props.args === "function") return props.args() ?? {}
					if (props.args !== null && typeof props.args === "object") return props.args
				} catch (_) {
					/* lazy reader may throw before args settle */
				}
				return {}
			}

			function PmrPreviewRow(props) {
				var args = readArgs(props)
				var source = typeof args.path === "string" ? args.path : typeof args.html === "string" ? "inline " + String(args.html.length) + "B" : ""
				return h(
					"span",
					{ "data-pmr-toolview": "preview", style: { opacity: 0.85 } },
					"pmr.preview" + (source.length > 0 ? " · " + source.slice(0, 80) : "") + " · screenshot + diagnostics"
				)
			}

			function PmrRenderRow(props) {
				var args = readArgs(props)
				var slot = typeof args.slot === "string" && args.slot.length > 0 ? args.slot : "main"
				var title = typeof args.title === "string" && args.title.length > 0 ? " · " + args.title.slice(0, 60) : ""
				return h(
					"span",
					{ "data-pmr-toolview": "render", style: { opacity: 0.85 } },
					"pmr.render · slot " + slot + title + " · final answer card"
				)
			}

			function PmrMarkdownRow(props) {
				var args = readArgs(props)
				var chars = typeof args.markdown === "string" ? args.markdown.length : 0
				return h(
					"span",
					{ "data-pmr-toolview": "markdown", style: { opacity: 0.85 } },
					"pmr.markdown" + (chars > 0 ? " · " + String(chars) + " chars" : "") + " · final answer"
				)
			}

			return {
				name: "dsh-pmr/client",
				inject: ["slots"],
				apply: function (ctx) {
					ctx.effect(function () {
						var style = document.createElement("style")
						style.textContent = FOOTER_CSS
						document.head.appendChild(style)
						return function () { style.remove() }
					})
					ctx.slots.inject("tool.call.toolview", function () {
						var views = {
							"pmr.preview": PmrPreviewRow,
							"pmr.render": PmrRenderRow,
							"pmr.markdown": PmrMarkdownRow
						}
						var disposers = Object.keys(views).map(function (tool) {
							try {
								return ctx.slots.register({ name: "tool.call.toolview", key: tool }, views[tool])
							} catch (_) {
								return null
							}
						})
						console.info("[dsh-pmr] toolview rows registered")
						return function () {
							for (var d of disposers) {
								if (d !== null) {
									try { d() } catch (_) { /* already gone */ }
								}
							}
						}
					})
					ctx.slots.inject("conversation.chat.turnTail", function () {
						var dispose = ctx.slots.register(
							{
								name: "conversation.chat.turnTail",
								id: "dsh-pmr",
								locale: "chat",
								order: 6000,
								inject: function (sessionId) {
									return {
										pmr: {
											load: function (turn, signal) {
												return fetchFrom(ROUTE, sessionId, turn, signal).then(function (payload) { return payload })
											},
											loadContent: function (turn, signal) {
												return fetchContent(sessionId, turn, signal)
											}
										}
									}
								}
							},
							PmrFinalCard
						)
						console.info("[dsh-pmr] turnTail seat registered")
						return function () {
							try {
								dispose()
							} catch (_) {
								/* already gone */
							}
						}
					})
				}
			}
		}
	})
})()
