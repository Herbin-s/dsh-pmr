/**
 * dsh-pmr preview worker: one-shot Bun.WebView render for pmr.preview.
 *
 * Protocol: argv[2] = JSON { html, width, dpr, height, timeoutMs, pngPath,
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
 * (unique error texts across passes), resourceFailures } }.
 * Errors print { ok: false, error } and exit 1.
 * The host owns the timeout and always reaps this process.
 */

const CLIENT_SOURCE_PATH = new URL("../client.js", import.meta.url)

async function loadCore() {
	const source = await Bun.file(CLIENT_SOURCE_PATH).text()
	;(0, eval)(source)
	const core = globalThis.__PMR_CORE__
	if (core === undefined) throw new Error("client.js did not expose __PMR_CORE__")
	return core
}

async function main() {
	const spec = JSON.parse(process.argv[2] ?? "{}")
	if (typeof spec.html !== "string" || spec.html.length === 0) throw new Error("html payload missing")
	if (typeof spec.pngPath !== "string" || spec.pngPath.length === 0) throw new Error("pngPath missing")

	const core = await loadCore()
	const width = Number.isInteger(spec.width) && spec.width > 0 ? spec.width : 736
	const height = Number.isInteger(spec.height) && spec.height > 0 ? spec.height : 900
	const maxCaptureHeight =
		Number.isInteger(spec.maxCaptureHeight) && spec.maxCaptureHeight >= height ? spec.maxCaptureHeight : 4096
	const dpr = Number.isFinite(spec.dpr) && spec.dpr > 0 ? spec.dpr : 2
	const doc = core.buildCardDocument(spec.html, {}, "preview")

	const consoleEntries = []
	const resourceFailures = []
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

	try {
		await view.navigate("about:blank")
		await view.cdp("Page.enable")
		await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false })
		await view.cdp("Network.enable")
		view.addEventListener("Network.loadingFailed", (event) => {
			resourceFailures.push({ url: String(event.requestId ?? "").slice(0, 40), errorText: String(event.errorText ?? "failed") })
		})

		const { frameTree } = await view.cdp("Page.getFrameTree")
		const mainFrame = frameTree.frame.id

		// One pass per theme: emulate the scheme, reload the card document
		// (its scripts re-run against the emulated media), paint the
		// DSH-like chat surface behind the transparent card, settle fonts
		// and rAF, resize the emulated viewport to the measured #pmr-root
		// height (up to maxCaptureHeight, matching the full-height iframe),
		// and capture the full rendered height.
		async function pass(theme, pngPath) {
			currentTheme = theme
			await view.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false })
			await view.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] })
			await view.cdp("Page.setDocumentContent", { frameId: mainFrame, html: doc })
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
				console: consoleEntries.slice(0, 40),
				consoleErrorCount: errorTexts.size,
				resourceFailures: resourceFailures.slice(0, 20)
			}
		}
		console.log(JSON.stringify(result))
	} finally {
		view.close()
	}
}

main().catch((error) => {
	console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
	process.exit(1)
})
