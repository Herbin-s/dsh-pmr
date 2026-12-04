/**
 * dsh-pmr preview worker: one-shot Bun.WebView render for pmr.preview.
 *
 * Protocol: JSON on stdin (or argv[2] for small standalone scenarios): { html, width, dpr, height, timeoutMs, pngPath,
 * darkPngPath }. The document is built with the SAME base template the card
 * iframe uses (client.js's __PMR_CORE__ is evaluated headlessly, so the
 * preview shows exactly what the sandbox will show), then rendered twice:
 * prefers-color-scheme emulated light over the light chat surface and dark
 * over the dark chat surface (CORE.PALETTES supplies both DSH-like surfaces).
 * Each PNG is clipped to the content height.
 *
 * Output: writes both screenshots, then prints one JSON line to stdout:
 * { ok, pngPath, darkPngPath, contentHeight, width, dpr, diagnostics:
 * { console (entries tagged with the theme they came from), consoleErrorCount
 * (unique explicit error texts across passes), uncaughtErrorCount, uncaughtErrors,
 * resourceFailures, managedDependencyFailureCount, managedDependencies } }.
 * Errors print { ok: false, error } and exit 1.
 * The host owns the timeout and always reaps this process.
 */

import { locationMapper, runtimeErrors } from "./runtime-errors.mjs"

const CLIENT_SOURCE_PATH = new URL("../client.js", import.meta.url)

async function loadCore() {
	const source = await Bun.file(CLIENT_SOURCE_PATH).text()
	;(0, eval)(source)
	const core = globalThis.__PMR_CORE__
	if (core === undefined) throw new Error("client.js did not expose __PMR_CORE__")
	return core
}

// This observer runs in the preview document before its first managed tag. HTTP success alone
// does not prove that the browser accepted a script (notably after an SRI or CORS failure).
function observeManagedLoads() {
	const seen = window.__pmrAssetLoads = Object.create(null)
	function record(event) {
		const element = event.target
		if (element?.matches?.("script[data-pmr-dependency],link[data-pmr-dependency]")) {
			seen[element.src || element.href] = event.type === "load" ? "loaded" : "error"
		}
	}
	document.addEventListener("load", record, true)
	document.addEventListener("error", record, true)
}

async function managedLoadReport(urls) {
	if (document.readyState !== "complete") {
		await new Promise(resolve => window.addEventListener("load", resolve, { once: true }))
	}
	return urls.map(url => ({ url, status: window.__pmrAssetLoads?.[url] ?? "unconfirmed" }))
}

async function main() {
	const spec = JSON.parse(process.argv[2] ?? await Bun.stdin.text())
	if (typeof spec.html !== "string" || spec.html.length === 0) throw new Error("html payload missing")
	if (typeof spec.pngPath !== "string" || spec.pngPath.length === 0) throw new Error("pngPath missing")

	const core = await loadCore()
	const width = Number.isInteger(spec.width) && spec.width > 0 ? spec.width : 736
	const height = Number.isInteger(spec.height) && spec.height > 0 ? spec.height : 900
	const maxCaptureHeight =
		Number.isInteger(spec.maxCaptureHeight) && spec.maxCaptureHeight >= height ? spec.maxCaptureHeight : 4096
	const dpr = Number.isFinite(spec.dpr) && spec.dpr > 0 ? spec.dpr : 2
	const managedUrls = spec.managedDependencyUrls ?? []
	const observer = managedUrls.length ? "<script>(" + observeManagedLoads.toString() + ")()</script>" : ""
	// Locate the slot in the empty template, not by searching the finished page for authored text.
	const slot = "<!--pmr-preview-fragment-->"
	const template = core.buildCardDocument(slot, {}, "preview")
	const compiledStart = template.indexOf(slot) + observer.length
	const doc = template.replace(slot, () => observer + spec.html)

	const consoleEntries = []
	const resourceFailures = []
	const managedDependencies = []
	const uncaught = []
	let activePass = null
	let currentTheme = "light"
	const view = new Bun.WebView({
		width,
		height,
		backend: { type: "chrome", url: false },
		console: (type, ...args) => {
			const line = args.map((a) => (typeof a === "string" ? a : String(a?.slice?.(0, 300) ?? JSON.stringify(a)))).join(" ")
			consoleEntries.push({ theme: currentTheme, type, text: line.slice(0, 500) })
		}
	})

	// The chat embeds cards from a trustworthy page with an opaque script-only sandbox.
	// about:blank alone is an insecure context; Chrome may reject CORS CDN requests there.
	// Serve only the blank shell on loopback; authored HTML is sent privately over CDP.
	let shell
	try {
		shell = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			fetch: () => new Response("<!doctype html><title>PMR preview</title>", { headers: {
				"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
				"Content-Security-Policy": "sandbox allow-scripts; " + core.CSP
			} })
		})
		await view.navigate(shell.url.href)
		const locate = locationMapper(doc, compiledStart + (spec.draftOffset ?? 0), compiledStart + spec.html.length, shell.url.href)
		view.addEventListener("Runtime.exceptionThrown", ({ data }) => activePass?.thrown(data.exceptionDetails))
		view.addEventListener("Runtime.exceptionRevoked", ({ data }) => activePass?.revoked(data.exceptionId))
		await view.cdp("Runtime.enable")
		await view.cdp("Page.enable")
		await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false })
		await view.cdp("Network.enable")
		const requestedUrls = new Map()
		view.addEventListener("Network.requestWillBeSent", ({ data }) => { requestedUrls.set(data.requestId, data.request.url) })
		view.addEventListener("Network.loadingFailed", ({ data }) => {
			resourceFailures.push({ theme: currentTheme, url: String(requestedUrls.get(data.requestId) ?? "").slice(0, 500), errorText: String(data.errorText ?? "failed") })
		})

		// One pass per theme: emulate the scheme, reload the card document
		// (its scripts re-run against the emulated media), paint the
		// DSH-like chat surface behind the transparent card, settle fonts
		// and rAF, resize the emulated viewport to the measured #pmr-root
		// height (up to maxCaptureHeight, matching the full-height iframe),
		// and capture the full rendered height.
		async function pass(theme, pngPath) {
			// setDocumentContent alone retains globals and timers from the light pass.
			if (theme === "dark") await view.navigate(shell.url.href)
			currentTheme = theme
			await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false })
			await view.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] })
			const { frameTree } = await view.cdp("Page.getFrameTree")
			activePass = runtimeErrors(theme, locate)
			await view.cdp("Page.setDocumentContent", { frameId: frameTree.frame.id, html: doc })
			if (managedUrls.length) {
				const records = await view.evaluate("(" + managedLoadReport.toString() + ")(" + JSON.stringify(managedUrls) + ")")
				for (const record of records) managedDependencies.push({ ...record, theme })
			}
			const surface = core.PALETTES[theme].bg
			const contentHeight = await view.evaluate(
				"(async () => {" +
					"document.documentElement.style.backgroundColor = " + JSON.stringify(surface) + ";" +
					"await document.fonts?.ready;" +
					"await new Promise((r) => setTimeout(r, 400));" +
					"await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));" +
					"const root = document.getElementById('pmr-root');" +
					"if (root) { const rect = root.getBoundingClientRect(); return Math.ceil(Math.max(rect.height, root.scrollHeight)); }" +
					"return Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight));" +
					"})()"
			)
			const measured = Math.max(40, Number(contentHeight) || height)
			const capturedHeight = Math.min(measured, maxCaptureHeight)
			if (capturedHeight !== height) {
				await view.cdp("Emulation.setDeviceMetricsOverride", {
					width,
					height: capturedHeight,
					deviceScaleFactor: dpr,
					mobile: false
				})
				await view.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")
			}
			await Bun.sleep(150)
			const { data } = await view.cdp("Page.captureScreenshot", {
				format: "png",
				captureBeyondViewport: true,
				clip: { x: 0, y: 0, width, height: capturedHeight, scale: 1 }
			})
			await Bun.write(pngPath, Buffer.from(data, "base64"))
			uncaught.push(activePass.report())
			activePass = null
			return {
				theme,
				pngPath,
				contentHeight: measured,
				capturedHeight,
				truncated: measured > capturedHeight,
				bytes: data.length
			}
		}

		const light = await pass("light", spec.pngPath)
		const dark = typeof spec.darkPngPath === "string" && spec.darkPngPath.length > 0
			? await pass("dark", spec.darkPngPath)
			: null

		const errorTexts = new Set(consoleEntries.filter((e) => e.type === "error").map((e) => e.type + ":" + e.text))
		const result = {
			ok: true,
			pngPath: light.pngPath,
			darkPngPath: dark === null ? null : dark.pngPath,
			contentHeight: light.contentHeight,
			capturedHeight: light.capturedHeight,
			truncated: light.truncated,
			width,
			dpr,
			diagnostics: {
				uncaughtErrorCount: uncaught.reduce((sum, pass) => sum + pass.count, 0),
				uncaughtErrors: uncaught.flatMap(pass => pass.errors),
				managedDependencies,
				managedDependencyFailureCount: managedDependencies.filter(entry => entry.status !== "loaded").length,
				console: consoleEntries.slice(0, 40),
				consoleErrorCount: errorTexts.size,
				resourceFailures: resourceFailures.slice(0, 20)
			}
		}
		console.log(JSON.stringify(result))
	} finally {
		try { view.close() } finally { if (shell) await shell.stop(true) }
	}
}

main().catch((error) => {
	console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
	process.exit(1)
})
