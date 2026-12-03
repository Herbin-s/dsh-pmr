
import { defineTool } from "@deepseek-ai/dsh-tools"
import { registerPmrTools } from "../lib/tools.js"

// 最小 cordis 桩：捕获注册结果
const registered = []
const ctx = { tools: { register: (def) => registered.push(def) } }
const config = {
  maxInlineBytes: 524288, maxMarkdownBytes: 131072,
  cardWidthPx: 736, cdnRecommended: ["cdn.jsdelivr.net"]
}
let vision = true
const handles = registerPmrTools({ ctx, config, resolveVision: async () => vision })

const byName = Object.fromEntries(registered.map((d) => [d.name, d]))
const session = { id: "s-test", header: { cwd: process.cwd() } }
const exec = (over = {}) => ({ agent: { session }, concludeTurnCalls: 0, concludeTurn() { this.concludeTurnCalls += 1 }, ...over })

// 1) 未受教育：markdown 应被拦
const sessionState = handles.stateFor(session)
let refused = null
try { await byName["pmr.markdown"].execute({ markdown: "x" }, exec()) } catch (e) { refused = e.message }
console.log("gate-refused:", /pmr.getStatus/.test(refused))

// 2) getStatus 解锁 + 返回结构
const status = await byName["pmr.getStatus"].execute({}, exec())
console.log("status-ok:", status.protocol.finalAnswer.includes("pmr.render"), "vision:", status.capabilities.vision)

// 3) markdown 成功 + concludeTurn + meta 投影
const e2 = exec()
const value = await byName["pmr.markdown"].execute({ markdown: "# Hello\n\nfinal" }, e2)
console.log("value:", JSON.stringify(value), "concluded:", e2.concludeTurnCalls === 1)
const meta = byName["pmr.markdown"].output.presentationMeta({ markdown: "# Hello\n\nfinal" }, value)
console.log("meta:", JSON.stringify(meta))

// 4) render 内容(纯函数投影, meta 只依赖 args/value)
const meta2 = byName["pmr.markdown"].output.presentationMeta({ markdown: "# Hello\n\nfinal" }, value)
console.log("meta-pure:", JSON.stringify(meta) === JSON.stringify(meta2))

// 5) render 内容渲染 (model-facing content = 精简交付确认，不重复回显全文)
const content = byName["pmr.markdown"].output.render({ markdown: "# Hi" }, value)
console.log("render:", JSON.stringify(content))

// 6) 空内容与超限拒绝
let empty = null; try { await byName["pmr.markdown"].execute({ markdown: "  " }, exec()) } catch (e) { empty = e.message }
console.log("empty-refused:", /non-empty/.test(empty))
let overLimit = null; try { await byName["pmr.markdown"].execute({ markdown: "x".repeat(131073) }, exec()) } catch (e) { overLimit = e.message }
console.log("limit-refused:", /above the/.test(overLimit))

// 7) text-only 模型：getStatus 教程切换
vision = false
const status2 = await byName["pmr.getStatus"].execute({}, exec())
console.log("textonly-path:", status2.protocol.finalAnswer.includes("text-only"), status2.capabilities.renderAvailable === false)
