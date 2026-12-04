/**
 * M4 scenario acceptance: three realistic deliveries, each driven through
 * the REAL preview worker (Bun.WebView) and the REAL card document builder.
 * Component-level acceptance for the render channel; the agent-in-the-loop
 * variant needs a vision-capable model route (see README).
 * Run from the repository root: bun scenarios.mjs
 */
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const CLIENT = new URL("./client.js", import.meta.url)
const WORKER = fileURLToPath(new URL("./preview-worker/worker.mjs", import.meta.url))

const clientSource = await Bun.file(CLIENT).text()
globalThis.window = undefined
eval(clientSource)
const CORE = globalThis.__PMR_CORE__
if (CORE === undefined) throw new Error("client core missing")

async function runPreview(html) {
  const dir = await mkdtemp(join(tmpdir(), "pmr-scenario-"))
  const pngPath = join(dir, "card.png")
  const darkPngPath = join(dir, "card.dark.png")
  const spec = JSON.stringify({ html, width: 736, height: 640, dpr: 2, pngPath, darkPngPath })
  const proc = Bun.spawnSync([process.execPath, WORKER, spec], { stdout: "pipe", stderr: "pipe" })
  const lines = String(proc.stdout).trim().split("\n")
  const parsed = JSON.parse(lines[lines.length - 1])
  return { parsed, pngPath, darkPngPath }
}

const TABLE_HTML = [
  "<h1>Failed-test clusters</h1>",
  "<table><thead><tr><th>Suite</th><th>Failed</th><th>Top error</th></tr></thead><tbody>",
  "<tr><td>session-format</td><td>4</td><td>snapshot mismatch</td></tr>",
  "<tr><td>agent-loop</td><td>2</td><td>empty anchor missing</td></tr>",
  "<tr><td>tools</td><td>1</td><td>UNKNOWN_TOOL</td></tr>",
  "</tbody></table>",
  "<div class=\"pmr-callout\" data-kind=\"warn\">2 clusters share the same root cause.</div>"
].join("")

const CHART_HTML = [
  "<h2>Latency by step</h2>",
  "<div class=\"pmr-chart-frame\"><svg viewBox=\"0 0 320 120\" width=\"320\" height=\"120\" role=\"img\">",
  "<rect x=\"10\" y=\"40\" width=\"40\" height=\"60\" style=\"fill:var(--pmr-accent)\" opacity=\"0.85\"><title>step1 60ms</title></rect>",
  "<rect x=\"60\" y=\"20\" width=\"40\" height=\"80\" style=\"fill:var(--pmr-accent)\" opacity=\"0.85\"><title>step2 80ms</title></rect>",
  "<rect x=\"110\" y=\"55\" width=\"40\" height=\"45\" style=\"fill:var(--pmr-accent)\" opacity=\"0.85\"><title>step3 45ms</title></rect>",
  "</svg></div>",
  "<span class=\"pmr-stat\"><b>80ms</b><span>p95 step</span></span>"
].join("")

const REPORT_HTML = [
  "<h2>Migration review</h2>",
  "<details open><summary>What changed</summary><p>Session format v3 to v4 with PTC vocabulary.</p></details>",
  "<details><summary>Risks</summary><p>Historical plugin lookup keys retained.</p></details>",
  "<pre><code>migrate(\"session-1\") // idempotent</code></pre>"
].join("")

const scenarios = [
  { name: "data-table", html: TABLE_HTML, expect: (p) => p.tableRows === 3 && p.callout === 1 },
  { name: "svg-chart", html: CHART_HTML, expect: (p) => p.chart === 1 && p.stat === 1 },
  { name: "details-report", html: REPORT_HTML, expect: (p) => p.detailsCount === 2 && p.copyButtons === 1 }
]

let failures = 0
for (const scenario of scenarios) {
  const { parsed, pngPath, darkPngPath } = await runPreview(scenario.html)
  if (parsed.ok !== true) {
    console.log("FAIL " + scenario.name + ": preview failed: " + parsed.error)
    failures += 1
    continue
  }
  const darkBytes = (await Bun.file(darkPngPath).stat()).size
  if (darkBytes === 0) {
    console.log("FAIL " + scenario.name + ": dark screenshot missing")
    failures += 1
    continue
  }
  const pngBytes = (await Bun.file(pngPath).stat()).size
  const view = new Bun.WebView({ width: 800, height: 700, backend: { type: "chrome", url: false } })
  try {
    await view.navigate("about:blank")
    await view.cdp("Page.enable")
    const tree = await view.cdp("Page.getFrameTree")
    await view.cdp("Page.setDocumentContent", { frameId: tree.frameTree.frame.id, html: CORE.buildCardDocument(scenario.html, {}, scenario.name) })
    await Bun.sleep(1200)
    const probe = await view.evaluate("(() => { const q = (s) => document.querySelectorAll(s).length; return { tableRows: q('tbody tr'), callout: q('.pmr-callout'), chart: q('.pmr-chart-frame svg'), stat: q('.pmr-stat'), detailsCount: q('details'), copyButtons: q('.pmr-copy') }; })()")
    const domOk = scenario.expect(probe)
    const diagnosticsOk = parsed.diagnostics.consoleErrorCount === 0 && parsed.diagnostics.resourceFailures.length === 0
    const pngOk = pngBytes > 2000
    const pass = domOk && diagnosticsOk && pngOk
    console.log((pass ? "PASS " : "FAIL ") + scenario.name + ": dom=" + JSON.stringify(probe) + " consoleErrors=" + parsed.diagnostics.consoleErrorCount + " png=" + pngBytes + "B")
    if (!pass) failures += 1
  } finally {
    view.close()
  }
}
console.log(failures === 0 ? "SCENARIOS-OK (3/3)" : "SCENARIOS-FAILED (" + failures + ")")
process.exit(failures === 0 ? 0 : 1)
