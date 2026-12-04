# dsh-pmr 设计稿 v1.0

Programmatic Message Rendering —— PMR 插件正式设计文档
状态：已对齐（16 条共识 + 三轮事实核查），待实现
日期：2026-11-20

---

## 1. 定位

PMR 接管**最终 agent 回复的渲染**：agent 的终答不再以 markdown 文本流式输出，而是通过 PMR 工具族交付——HTML/JS 富卡片（`pmr.render`）或纯文本兜底（`pmr.markdown`）。定位是"每条终答都是一张可交互卡片"。

- 归宿：自用插件，`dsh-pmr`，dsh-* 家族成员（双半体 cordis 插件）
- 表面：v1 仅 Web GUI；桌面端共享实现顺带获得；TUI/headless 不处理
- 威胁模型：防护"渲染器加载恶意/受损资源"（SRI/CSP/预检），**不假设 agent 恶意**

## 2. 总架构

```
┌─ DSH Host ──────────────────────────────────────────────┐
│  dsh-pmr (host 半体, dist/index.js)                      │
│  ├─ ctx.tools: pmr.getStatus / preview / render / markdown │
│  ├─ 教育门禁状态（per-session 内存 Map）                  │
│  ├─ preview worker: Bun.WebView(Chrome) 子进程            │
│  │   （bunPath 可配置，无需启动交互式 shell）             │
│  └─ 版本链: 每次 render → tool/result.meta 快照（不可变） │
└──────────────────────────────────────────────────────────┘
            │ session 事件（tool/call + tool/result.meta）
            ▼
┌─ Web Client ────────────────────────────────────────────┐
│  dsh-pmr (client 半体, dist/client.js)                   │
│  ├─ conversation.chat.turnTail → 终答卡片（turn 级身份）  │
│  ├─ tool.call.toolview (key=pmr.preview/pmr.render)      │
│  │   → 过程行（预览缩略图/渲染状态）                       │
│  └─ 沙箱: iframe sandbox="allow-scripts"（无 same-origin）│
│      + 基础文档模板（token/组件样式/小工具集）             │
└──────────────────────────────────────────────────────────┘
```

不改 `dsh-web-fork`（它只承载 Bun 运行时补丁，0 个 UI 提交）；全部走已验证的插件通道。

## 3. 工具协议

### 3.1 四工具总览

| 工具 | 作用 | 注册条件 |
|---|---|---|
| `pmr.getStatus` | 状态+教程+设置+能力分支+推荐清单；教育门禁的钥匙 | 常开 |
| `pmr.preview` | Bun.WebView 试渲染：截图+诊断+安全预检；对内容签发哈希 | `when`: 路由模型有 image 输入 |
| `pmr.render` | 不可变快照入 session + 渲染终答卡片 + `concludeTurn()` | 同上（preview 是它的门禁） |
| `pmr.markdown` | 文本终答兜底；纯文本模型唯一通道 + `concludeTurn()` | 常开 |

终答协议（写入 getStatus 教程与工具描述）：**终答必须且只能经 `pmr.render`（须先 preview）或 `pmr.markdown` 交付**。允许过程性 text（简短过渡），但收尾交付走工具。`pmr.render`/`pmr.markdown` 成功路径调用 `exec.concludeTurn()`——turn 以 completed 机制收尾，模型无需再发收尾 text（空内容收尾合法，agent-loop 有 empty-anchor 测试背书）。

### 3.2 pmr.getStatus

```ts
pmr.getStatus({})
// 返回（结构化 JSON，同时人类可读）:
{
  protocol: {          // 教程：终答通道、preview 门禁、版本链语义、存放位置约定
    finalAnswer: '...',
    previewGate: '...',
    versionChain: '...'
  },
  settings: {          // 当前生效配置（含默认值与上限）
    interactive: true, maxInlineBytes: 524288,
    cdnRecommended: ['cdn.jsdelivr.net', 'unpkg.com', 'esm.sh', 'cdnjs.cloudflare.com'],
    storageDir: join(homedir(), '.dsh', '.pmr', '<project>')
  },
  capabilities: {      // 按当前路由模型动态生成
    vision: true,      // false 时教程直接引导只用 pmr.markdown
    previewAvailable: true
  },
  components: ['table', 'card', 'code', 'callout', 'chart-frame', 'stat', 'details']
}
```

**教育门禁**：未读时其他三个 pmr 工具返回纠正性错误（`isError` 结果："call pmr.getStatus first"），烧一次调用换显式确认；**每 session 重置**（host 内存 Map，session dispose 清除）。

### 3.3 pmr.preview

```ts
pmr.preview({ path?: string, html?: string, viewport?: { width?: number } })
// path 优先（相对 settings.storageDir）；html 内联用于快速自检（同样计哈希）
// 返回: { image: <durable attachment 截图>, diagnostics: {...}, sha256, bytes }
```

- 引擎：**Bun.WebView Chrome backend**。免起 HTTP 服务：CDP `Page.setDocumentContent` 直接喂包装后的完整文档（参考 `agent-artifacts` 项目中的 `src/render/screenshot.ts`：串行队列 + backlog 上限 + 内容 hash 缓存）。
- 截图：卡片基线视口 736×dpr2；整页用 CDP `Page.captureScreenshot {captureBeyondViewport}`。
- 诊断（截图之外的机器可读报告）：console 错误/警告（构造参数自定义 handler）、资源加载失败（CDP `Network.responseReceived` 订阅）、CSP 违规预演（report 收集）、超限资源、SRI 建议（对非推荐 CDN 的脚本提示加 integrity）。**诊断从截图上看不出的问题靠它兜底，没有它门禁就是形式主义。**
- 成功 → 对规范化内容字节算 sha256，登记进 session 门禁表（供 render 校验）。
- 截图经 DSH attachment 系统回给模型（PTC 模式下图片子结果自动成为 run 后附加上下文，兼容）。
- 已知限制（照实写进工具描述）：evaluate 同一 view 单飞；无 fullPage 高级 API（用 CDP 补）；worker 有状态不进 cluster。

### 3.4 pmr.render

```ts
pmr.render({ path?: string, html?: string, slot?: string, title?: string })
// 成功 → { slot, version, parentVersion, sha256, bytes, url?: spillRef }
// 失败 → 结构化错误（门禁未过 / 哈希不匹配 / 超限）
```

- **内容绑定门控**：渲染内容 sha256 必须等于本 session 最近一次成功 `pmr.preview` 登记的哈希；不一致 → 拒绝："content changed since preview; preview again"。文件模式 render 时重读文件重算哈希（预览后又被编辑的情况会被拦下）。
- **版本链**：每次成功调用 = 一个不可变版本节点。快照来源：path 模式 host 读文件字节；html 模式即参数本身。版本数据进 `tool/result.meta`（见 §5），parent 自动取该 slot 当前最新版本。
- 输入以 **path 为主**（HTML 主形态 = 集中草稿文件 `~/.dsh/.pmr/<项目名>/<slug>.html`，getStatus 返回绝对项目目录）；html 内联口子留给 PTC 程序直出（注意：内联大 HTML 会随 run_code 程序源进模型历史，引导文案提示优先写文件）。
- 超过 `maxInlineBytes` 的内联 → 拒绝并指引走文件；快照本体超过阈值 → `ctx.spillStore.saveText()` 存 spill，meta 只带引用。
- 成功后 `exec.concludeTurn()`。

### 3.5 pmr.markdown

```ts
pmr.markdown({ markdown: string })
// 成功 → { bytes }; 终答以标准 markdown 排版呈现在终答卡片位
```

- 兜底通道：模型判断不适合卡片时、以及**纯文本模型的唯一通道**。
- 纯文本模型分支：`pmr.preview`/`pmr.render` 用 `when: async ({ modelSelection }) => (await ctx.llm.resolveModelInfo(provider, model)).inputModalities?.includes('image') === true` 注册（resolveModelInfo 失败/未知模型 → false，fail-closed，对齐 read_image 的"能力未知即拒绝"哲学；`when` 内部自行容错，抛错会以 TOOL_ACTIVATION_FAILED 杀 turn）。

### 3.6 过程行（toolview）

`pmr.preview`/`pmr.render` 注册 `tool.call.toolview` keyed 视图（key=工具名）：preview 行显示缩略截图与诊断摘要；render 行显示版本号与状态。已完成的 turn 里折叠进进程组——终答本体不在这，在 turnTail。

## 4. 状态机与门禁

```
session 开始
  │
  ▼
[未受教育] ──任何 pmr.* 调用（除 getStatus）──▶ 纠正性错误
  │ pmr.getStatus()                                │
  ▼                                                │
[已受教育] ◀───────────────────────────────────────┘
  │
  ├─ pmr.preview(内容X) 成功 ──▶ 门禁表[session] = {sha256(X), callId}
  │                              内容变更后旧登记作废
  ├─ pmr.render(内容Y) ── sha256(Y)==登记? ──▶ 版本链追加 v(n+1) ─▶ concludeTurn
  │                          └─ 否则拒绝
  └─ pmr.markdown ────────────────────────▶ concludeTurn
```

- 门禁表：host 内存，session 作用域；session 结束/插件卸载即清。
- 版本链查询：客户端从 session 事件流投影（`tool/result` 过滤 meta.pmr），天然按 seq 有序，重放一致。

## 5. Session 载荷结构（tool/result.meta）

零 SessionEventMap 变更、零版本提升——走 meta（JsonValue、对 core 不透明、官方文档定位即"Host presenters and Client renderers"通道）：

```jsonc
// tool/result.meta（pmr.render 成功）
{
  "pmr": {
    "kind": "render",
    "slot": "report",            // 缺省 = 首个 slot "main"
    "version": 2,
    "parentVersion": 1,           // 版本链；首版为 null
    "sha256": "…",
    "bytes": 18432,
    "title": "失败测试聚类分析",
    "storage": { "kind": "inline" }             // 小内容：快照内嵌
                // 或 { "kind": "spill", "ref": "…" }  // 大内容：spill 引用
    "preview": { "callId": "<preview call id>", "sha256": "…" }, // 门禁可追溯
    "renderedAt": "2026-11-20T10:32:11+08:00"
  }
}
```

- **不可变性**：append-only 日志保证；agent 无法改写历史版本（没有编辑工具，只有追加）。
- 快照取回：inline 直接用；spill 走 `ctx.spillStore` 取回指引。
- `pmr.markdown` 同理：`{ pmr: { kind: "markdown", markdown | storage, bytes } }`。
- 版本浏览 UI：v1 不做（数据已在日志，后续加 UI 不返工）。

## 6. 渲染管线（client 半体）

### 6.1 终答卡片（turnTail）

- 挂点：`ctx.slots.inject('conversation.chat.turnTail', …)` 注册 list 条目——turn 级身份、`turn/end` 后渲染、位于 closing 消息下方，语义即"本 turn 最终输出区"。
- 数据投影：仿 ui-plan 模式，从 chat 快照/session 事件按 turn 坐标取该 turn 最后一个 `meta.pmr` 结果；无 pmr 结果的 turn 返回 null 不占位。
- 卡片内容：render → 沙箱卡片（§6.2）；markdown → 标准消息排版（视觉与普通 assistant 消息一致，仅外框标记来源）。
- 同 turn 多次 render（修复迭代）：卡片显示最新版本，行内版本徽标（v2），旧版本在日志。

### 6.2 沙箱卡片

**草稿与沙箱分层**：预览和交付先检查 agent 写的 HTML/CSS，一次报告所有手写的脚本、样式表、`@import` 和脚本/样式预加载。通过后才注入显式选择的托管文件；不会自动替换 URL 或调整脚本执行顺序。这是源代码规则，不修改下面的浏览器 CSP，也不作用于历史快照。

- 基座：iframe `sandbox="allow-scripts"`（**无 allow-same-origin**）+ blob/srcdoc 注入。自带实现（feature 插件间禁止互 import，documentpreview 的 bootstrap 模式作为蓝本自带副本）。
- CSP（基础文档模板内 meta）：
  ```
  default-src 'none';
  script-src 'unsafe-inline' 'unsafe-eval' blob: https:;   // 任意 CDN + 内联/程序化脚本
  style-src  'unsafe-inline' https:;
  img-src data: blob: https:;  font-src data: https:;
  connect-src 'none';          // 无 fetch/XHR/WebSocket（见 §8 tradeoff）
  frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
  ```
- 生命周期：卡片进入视口才挂 iframe（懒挂载）；turn 滚出缓存区卸载释放；Blob URL 撤销。

### 6.3 设计系统薄基座（随模板注入）

- **主题 token 桥**：client 从 ui-theme 读取当前明暗主题，把色板/字体/间距写成 CSS custom properties 注入模板根——深浅色自适应是底线。
- 组件样式：table、card、code block、callout、chart-frame（图表容器栅格）、stat、details 折叠——一份共享 CSS，所有版本复用，agent 少写 90% 排版 CSS。
- 小 JS 工具集（<10KB）：tab 切换（details 增强）、代码块复制按钮。
- 外部库在 `dependencies` 声明（预置或会话 cdnjs 导入）。`cdnRecommended` 仅为信息字段，不给草稿中的外部脚本或样式表放行。

## 7. Preview 引擎细节

```
host 工具 pmr.preview
  └─ spawn（配置项 bunPath）preview-worker.mjs
       ├─ Bun.WebView({ console: handler, backend: 'chrome' })
       ├─ CDP Page.setDocumentContent(包装后文档)   // 免 HTTP 服务
       ├─ 订阅 Network.responseReceived → 资源失败清单
       ├─ 等待: 字体就绪 + 双 rAF + 网络静默窗口
       ├─ Page.captureScreenshot（viewport; 整页 captureBeyondViewport）
       ├─ 汇总诊断 JSON → stdout（长度受限）
       └─ 退出（worker 一次性，天然隔离；串行队列 + backlog 上限 + 内容 hash 缓存）
```

- worker 失败/超时（默认 15s，可配）→ preview 返回结构化失败，不阻塞重试。
- 截图写临时文件 → host 经 attachment 系统登记 → 模型可见。

## 8. 安全模型（分层）

| 层 | 机制 | 防什么 |
|---|---|---|
| 隔离 | iframe 无 same-origin + sandbox=allow-scripts | 卡片 JS 触碰宿主应用/同源数据 |
| 出网 | connect-src 'none'；资源仅 script/style/img/font 标签通道 | 任意 XHR/WS 外联与数据外带 |
| 资源完整性 | 托管文件锁定精确版本及 SRI；浏览器校验失败不登记本次预览 | CDN 返回内容与锁定值不符 |
| 预检 | preview 的 CSP report 收集 + 试渲染 | 交付前发现违规/坏资源 |
| 资源上限 | 单卡 HTML ≤ maxInlineBytes×N；iframe 懒挂载/滚出卸载 | 资源耗尽 |

**边界**：五文件默认上限约束卡片选择的托管文件，不是网络总量控制。CSP 仍允许 HTTPS 资源；静态校验不分析内联 JS 和已加载库的运行时行为。普通图片、字体继续按原有 CSP 加载；依赖 fetch 获取数据的库仍受 `connect-src 'none'` 限制。

## 9. 装配与工程

### 9.1 包结构（按 dsh-plugin-template 双半体）

```
dsh-pmr/
├─ package.json          # dsh: { client: { platform: 'web', inject: [
│                        #   '@deepseek-ai/dsh-client-ui-conversation',
│                        #   '@deepseek-ai/dsh-client-ui-theme' ] },
│                        #   dsh.bundle.patch → ./cordis.patch.yml
├─ cordis.patch.yml      # - insert: [{ id: pmr, name: dsh-pmr }]
├─ src/server/           # host: 工具注册、门禁、版本链、preview worker 调度
├─ src/client/           # client: turnTail 卡片、toolview 行、沙箱、主题桥
├─ src/shared/           # meta 契约类型（host/client 共用）
├─ preview-worker/       # Bun.WebView worker（独立打包，绝对路径 bun 启动）
├─ assets/locale/{en,zh}.json
├─ scripts/build.ts      # 基于 dsh-plugin-dev /build（externals 检查）
└─ test/
```

### 9.2 装载（两个 home 同模式）

1. `<home>/profiles/web/package.json` 加 `"dsh-pmr": "link:/path/to/dsh-pmr"`，用当前检出目录的绝对路径替换 `/path/to/dsh-pmr`；
2. `dsh.profile.bundles` 列表加入 `dsh-pmr`（插件自带 cordis.patch.yml 即生效）；
3. 目标 home：实验 GUI 用 `state/dsh-home`，真实部署用 `~/.dsh`——两边各装一次。
4. 迭代规则：host 代码改动 → 重启 `dsh web`；client 改动 → 刷新页面；仅配置热更新。

### 9.3 工具链注意

- 模板锁定 Bun canary 1.4.4 (revision 963452075e9d) 且 `~/.local/share/dsh-plugin-toolchain` 尚未安装；本机 bun 为 1.4.5。起步时先跑模板的工具链安装步骤，或放宽 `check-toolchain.ts` 的 revision 校验。
- 宿主不一定继承终端的 `PATH`。预览默认先查用户安装目录，再从宿主 `PATH` 启动 `bun`；可用 `bunPath` 明确指定可执行文件。

## 10. 测试与验收（Q14：日常可用级）

- **单测（host）**：教育门禁状态机（未读拦截/每 session 重置）；哈希绑定（预览后编辑被拦）；版本链 meta（追加/parent 正确/spill 分流）；markdown 通道；能力分支 fail-closed。
- **单测（client）**：meta 投影（turn → 卡片数据）；CSP meta 生成；主题 token 桥（明/暗）。
- **场景验收（3 个真实场景，带密钥 e2e）**：
  1. 数据表格：多轮工具结果 → 终答卡片呈现可排序/折叠表格；
  2. SVG 图表：程序生成 SVG + CDN 库增强 → 交互卡片；
  3. 折叠报告：长文报告用 details 分节 + 修复迭代产生 v2（旧版本日志可查）。
- 通过线：session 恢复后卡片按当时版本重现；纯文本模型路由下只见 getStatus+markdown。

## 11. 里程碑

- **M1 骨架**：双半体包 + 装载跑通 + getStatus 教育门禁 + markdown 通道 + turnTail markdown 卡片（无沙箱）。
- **M2 渲染**：render 工具 + 版本链 meta + 沙箱卡片 + 设计系统基座 + concludeTurn。
- **M3 preview**：Bun.WebView worker + 截图/诊断 + 哈希门控 + toolview 过程行。
- **M4 打磨**：能力分支、spill 大内容、3 场景验收、双 home 装载、README/配置文档。

## 12. 风险与开放问题

1. **turnTail owner props 极简**（{turn, seq, openFile}）——卡片数据全靠事件投影，M1 里最先验证这条数据链。
2. **iframe 内相对资源**：v1 不支持卡片加载本地相对文件（documentpreview 交互模式的 readRelated 通道留作 v2）。
3. **PTC 内联大 HTML 进历史**：引导优先写文件；`maxInlineBytes` 拦截兜底。
4. **preview worker 与 host 并发**：串行队列限制并发=1，多 agent 同 session 并发 preview 排队（backlog 上限防积压）。
5. **concludeTurn 与 steering**：turn-stopping 监听器仍可续步——符合预期（用户打断权优先），文档记录即可。
6. **模板工具链 revision 校验**：起步第一件事处理（§9.3）。

## 13. 关键事实依据（节选）

- concludeTurn/空收尾：`packages/core/agent-loop/src/agent.ts:592-603`、`loop.spec.ts:1620-1652`；契约 `packages/core/tools/src/contracts.ts:254-261`
- turnTail/toolview 契约：`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts:5610-5728, 666-730`；ui-plan 投影先例 `packages/client/ui-plan/src/client/index.ts:79-96`
- meta 持久化通道：`packages/core/tools/src/contracts.ts:160`、`packages/core/session/lib/types/types.d.ts:382`
- 能力检测：`packages/fs/tool-fs/src/read-image.ts:114-139`；条件注册 `contracts.ts:105-125`、tool-web 先例 `tool-web/src/fetch.ts:516`
- 本机装配：`state/dsh-home/profiles/web/package.json`（link: 装载先例）；`dsh-slot-lens`（纯 client 插件）、`dsh-next-prompt-suggestion`（双半体先例）
- Bun.WebView：`agents/skills/lightweight-webview-browser/references/bun-webview.md`；`agent-artifacts` 项目中的 `src/render/screenshot.ts`（setDocumentContent 模式）
