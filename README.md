# dsh-pmr

Programmatic Message Rendering for DeepSeek Harness：把 agent 的**最终回复**从 markdown 文本流升级为可交互的沙箱 HTML 卡片（`pmr.render`），markdown 文本通道（`pmr.markdown`）作为兜底。设计全文见 [DESIGN.md](./DESIGN.md)。

## 工具族

| 工具 | 作用 | 注册条件 |
|---|---|---|
| `pmr.getStatus` | 协议教程 + 当前设置 + 能力分支；教育门禁的钥匙（每 session 首次必读，其他 pmr 工具未读时返回纠正性错误） | 常开 |
| `pmr.preview` | Bun.WebView 离屏渲染：**亮/暗双主题截图**（`screenshot`/`screenshotDark` 两个 PNG 路径，用 `read_image` 检视）+ 诊断（console 错误/资源失败，按主题打标）；对内容登记 sha256 | 路由模型声明 image 输入 |
| `pmr.render` | 交付终答卡片：哈希门控（必须与最近一次成功 preview 的内容一致）+ 不可变版本链 + `concludeTurn` 收尾 | 同上 |
| `pmr.markdown` | 文本终答兜底；纯文本模型的唯一通道 + `concludeTurn`。卡片侧用 GUI 自己的 `MarkdownText` 渲染（与助手消息同排版/代码块/KaTeX/主题，平台基线模块，require 失败自动回退纯文本） | 常开 |
| `pmr.search_cdnjs_lib` | 搜索 cdnjs；按准确名称查版本、按名称和版本查可导入的 JS/CSS 文件，不执行代码 | 同 `pmr.preview` |
| `pmr.import_cdnjs_lib` | 把精确版本的单个文件及其 SRI 哈希登记到当前会话，返回依赖 ID，不自动加载 | 同 `pmr.preview` |

终答协议：每条终答必须且只能经 `pmr.render`（先 preview）或 `pmr.markdown` 交付，交付即结束 turn。

## 按卡片选择 cdnjs 依赖

`pmr.getStatus().dependencies` 列出 `presets`、本会话的 `imports`、`maxPerCard` 和 `lastPreview`。预置 `echarts`（5.6.0）与 `mermaid`（11.12.0），都固定到官方浏览器构建和 SHA-512，无需先搜索或导入。预置和导入都不等于加载：只有卡片选中的文件才会下载；`lastPreview` 是最近通过预览的文件 ID，不是终端用户浏览器的加载回执。

```js
// Use only ECharts in this card. Do not add a script tag for the library.
await tools["pmr.preview"]({ path: "sales.html", dependencies: ["echarts"] })
// Inspect both screenshots and diagnostics; only then deliver the same selection.
await tools["pmr.render"]({ path: "sales.html" })
```

其他库先用 `search_cdnjs_lib({ query })` 找到准确名称，再查 `{ name }` 的版本、`{ name, version }` 的文件；用 `import_cdnjs_lib({ name, version, file })` 登记并把返回的 `id` 传给预览。前者可用 `limit` 限制返回量，版本和文件列表可用 `offset` 翻页，文件列表支持 `fileFilter`。宿主只从 cdnjs 官方 API 读取元数据，不在宿主执行第三方 JS。浏览器使用完整性校验（SRI）和匿名跨域模式加载；校验或加载失败、未确认加载时，不能用这次预览交付含这些依赖的卡片。

**默认每张卡最多 5 个不同的托管文件**：每个 JS 或 CSS 文件各算一个，两个预置都不选时占用为零。超限在启动浏览器前拒绝。调整 `maxDependenciesPerCard`（0–12，0 表示不允许卡片选择托管依赖）；大体积的单个库也可能较慢，优先只加载当前卡确实需要的文件。这个数量不限制库的间接请求或总耗时。

**草稿里的外部 JS/CSS 统一用 `dependencies` 声明。** `preview` 在启动浏览器前、`render` 在交付前，都对原始 HTML 执行同一检查；一次报出发现的全部违规，附草稿行列、片段及改法。不会替 agent 删代码或换源：

- 手写外部脚本、样式表：精确匹配预置或已导入文件时，提示对应的 ID；已选中的只需删除重复引入。
- 其他版本、其他构建或来源：拒绝，不推测可替代的库；需要时先查找并显式导入适用的 cdnjs 文件。
- 样式表中的 `@import`、脚本或样式的 `preload` 和 `modulepreload` 同样拒绝。
- 内联业务 JS/CSS、普通图片和字体及其预加载不受影响。只检查新预览或交付的源码，不分析运行时 JS 或库的间接请求，不重新校验已交付的历史快照。

预览和交付锁定同一组文件及顺序。更换依赖、顺序或 HTML 都需重新预览。历史卡片保留交付时的 URL 和哈希，不依赖当前会话的导入表；仍需 CDN 可达，不是离线缓存。首版针对普通浏览器脚本和 CSS，不是 npm/ESM 安装器或第三方代码安全审计。

## 卡片底栏

只有本回合的 PMR 卡片已显示底栏时，才隐藏同回合的原生助手工具栏；普通回复、用户气泡以及卡片加载失败时的原生操作不变。有鼠标时，只有移入底栏控件所在的区域才会触发悬停显示；正文和底栏右侧空白不触发。键盘聚焦底栏控件或打开用量详情时也会保持显示；无悬停能力的设备上底栏常显。

Markdown 与可视化终答都有复制、本轮用量和结束时间。Markdown 复制原文；可视化卡片复制点击时的可见文字，可以用 `data-pmr-copy` 指定要复制的区域。图表没有可见文字时优先取可访问性描述，再回退到卡片标题；不复制 HTML 源码。

用量来自宿主对该回合的统计，点开可查看模型和 token 明细；缺少统计的旧回合不显示用量按钮，不用估算值补齐。时间使用回合结束时间，不随重新打开卡片而重置。

## 安装（任意 DSH_HOME）

先检出本仓库。在仓库根目录运行 `git rev-parse --show-toplevel`，得到下面要填入的绝对路径。

1. 在目标 DSH 配置目录的 `profiles/web/package.json` 中，为 `dependencies` 加入 `"dsh-pmr": "link:/path/to/dsh-pmr"`，把 `/path/to/dsh-pmr` 替换为上一步的结果。
2. 同文件 `dsh.profile.bundles` 数组加：`"dsh-pmr"`
3. 在该目录跑 pnpm install，然后重启 `dsh web`

迭代规则：host 代码（lib/、preview-worker/）改动需重启宿主；client 改动（client.js）刷新页面即可。

## 配置（cordis patch 覆盖，含默认值）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `routePath` | /api/plugins/pmr | 客户端卡片数据路由前缀 |
| `storageRoot` | `~/.dsh/.pmr` | 草稿集中存放的根目录，与当前 DSH 配置目录无关；覆盖时须填写绝对路径 |
| `maxInlineBytes` | 524288 | 内联快照阈值；超过走 spill（挂了后端时） |
| `maxFileBytes` | 2097152 | 渲染源硬上限 |
| `maxDependenciesPerCard` | 5 | 单张卡最多同时选择的不同 cdnjs 托管文件数，可设为 0–12 |
| `maxMarkdownBytes` | 131072 | markdown 终答上限 |
| `cardWidthPx` | 736 | 卡片/预览基线宽度 |
| `bunPath` | 自动查找 | 优先使用 `BUN_INSTALL`（未设置时为 `~/.bun`）下的 `bin/bun`，Windows 为 `bin/bun.exe`；未找到则使用宿主 `PATH` 中的 `bun`。若宿主找不到 Bun，可填写可执行文件的实际绝对路径。 |
| `previewTimeoutMs` | 15000 | preview worker 超时 |
| visionModelPatterns | [] | 视觉模型逃生口：精确 id 或通配后缀(如 flash 结尾)，命中即视为支持图像(优先于目录元数据)；门禁判定会写宿主日志 [dsh-pmr] vision gate |
| `cdnRecommended` | jsdelivr/unpkg/esm.sh/cdnjs | 状态中保留的 CDN 列表，不是脚本或样式的放行名单 |

## 草稿存放位置

`pmr.getStatus` 返回当前项目的绝对目录 `settings.storageDir`。与 `memories` 一样，Git 项目取工作树根目录名，其他项目取会话工作目录名；同名项目共用一个目录。将 HTML 写入该目录，再向 `pmr.preview` 和 `pmr.render` 传文件名（或目录内的绝对路径），不要在工作区创建 `.pmr`。例如项目 `demo` 的草稿位于 `~/.dsh/.pmr/demo/`。只使用 Markdown 或内联 HTML 不会创建草稿目录。会话中的已交付卡片和临时预览截图仍按原方式存储。

## 重要：render 通道需要视觉模型

`pmr.preview`/`pmr.render` 按**路由模型是否声明 image 输入**注册（fail-closed：能力未知视为纯文本）。当前部署的模型（glm-5.3、deepseek 系列）均为纯文本，因此只有 markdown 通道活跃——这是设计行为（Q7 共识：避免不能视觉自检的模型产出糟糕卡片）。要启用 render，把会话路由到任一视觉模型即可，无需改插件。

## 主题与预览一致性

- **卡片背景透明**：卡片文档不设底色，直接坐在聊天表面上，深浅主题都不突兀。
- **跟随宿主主题**：client 从 `<body>` 采集 DSH 的 `--dsw-alias-*` 令牌（DSH 把调色板定义在 body 上）并桥进卡片，同时把宿主解析后的 `color-scheme` 钉到卡片 `:root`——DSH 切深色，卡片立即深色，与系统偏好无关。
- **无令牌时自动回退**：内置一套与 DSH 亮/暗值对齐的回退色板（取自 ui-theme design-platform.css），经 `prefers-color-scheme` 切换，保证预览与外部宿主也能正确呈现。
- **模型侧默认样式规则**：`pmr.getStatus` 返回 `styling` 段（令牌清单、已渲染元素、`.pmr-*` 组件类、硬性规则、起步模板），模型不再自行发明配色。
- **双主题预览**：preview worker 用 `Emulation.setEmulatedMedia` 把同一份卡片在亮/暗两种聊天表面各截一张（按内容高度裁剪），亮度差异经像素验证（亮≈252 / 暗≈31）。交付前两图都过，深色下不可读的卡片进不了消息流。
- **脚本异常反馈**：`uncaughtErrorCount` 统计两轮预览期间仍未处理的异常出现次数（同一问题亮暗各出现一次就计两次）；`diagnostics.uncaughtErrors` 按主题返回最多 20 条详情，区分脚本异常和未处理的 Promise 拒绝。可定位时提供草稿行列（从 1 开始）及短堆栈；外部脚本位置不冒充草稿位置。`console.error` 仍单独统计。非零时应修复并重新预览，但不新增交付硬门槛；预览结束后的交互错误不在观察范围。
- 移动端说明：iOS Safari/WKWebView 对 `srcdoc` + `sandbox` iframe + postMessage 链路支持完好（已在 WKWebView 实测：渲染、脚本、高度上报全通）；此前"手机空白"的根因是令牌采集读错元素导致深色模式下回退浅色前景（近黑文字叠深色背景不可见），加上 spilled 内容取回引用错误，两者均已修复。另加了沙箱看门狗：6 秒内无 load 事件/高度消息会在卡片处显示诊断文字而非无声空白。

## 卡片持久化（重启不丢）

投递的 `meta.pmr` 本就随 `tool/result`/`tool/ptc-dispatch` 落进会话日志；v1 的卡片数据只存于宿主内存 tracker，宿主重启即丢。现在注册 `pmrFinal` 会话投影（`ctx.sessionProjections`）：框架对 committed 事件驱动同一个 fold、按 session 做 checkpoint，重启后首次读取自动从 checkpoint 或日志回放——卡片随会话恢复。宿主没有该服务时自动回退纯内存 tracker（行为同 v1）。已用真实会话日志验证：重启前会话 5008 事件重放精确恢复 turn 41/42 两条终答（含全文 markdown）。注意：重启后 GUI 里继续旧对话会生成新 session id；旧 turn 的卡片要在旧会话（会话列表中重启前那条）里查看。依赖 zod 4.6.6（与宿主同版本）。

## 验证

- `node --test --test-concurrency=1`：运行离线回归，包含目录检索/校验、会话隔离、数量限制、哈希门禁和历史卡片快照。
- `PMR_TEST_CDNJS_LIVE=1 node --test test/cdnjs-live.test.js`：可选联网验收。在真实预览浏览器内用两个预置库生成 SVG，验证亮暗两遍，并确认错误 SRI 会阻止交付。
- `PMR_TEST_BROWSER=1 node --test test/runtime-errors.test.js`：真实浏览器验证同步、定时器和 Promise 异常，确认已处理的拒绝不误报、改稿后结果清零。该验收不需要外网。
- `bun scenarios.mjs`：3 场景验收（数据表格/SVG 图表/折叠报告），走真实 preview worker + 真实卡片文档构建器
- M1 端到端（agent 真实 turn → markdown 卡片渲染于消息流）已在本机验证；render 通道的 agent 级端到端待视觉模型路由

## 架构

```
lib/index.js     host 入口：Config、live 事件订阅、/final 与 /content 路由（投影优先、live 兜底）
lib/tools.js     终答工具定义、依赖选择、预览与交付门禁
lib/authored-deps.js  原稿 HTML/CSS 外部依赖校验及批量修复提示
lib/cdnjs*.js    cdnjs 元数据目录、预置配方及会话导入工具
lib/state.js     per-session 状态（教育门禁、preview 哈希登记、版本分配）+ 内容读取双上限
lib/tracker.js   投递 fold 纯函数（原生 tool/result 与 PTC tool/ptc-dispatch 双模式，含界窗口）
lib/projection.js pmrFinal 会话投影：框架驱动同一 fold 并按 session checkpoint，重启后自动从日志恢复卡片
lib/guide.js     模型文案：工具描述、门禁错误、getStatus 教程
client.js        浏览器半体：__PMR_CORE__（纯文档构建器/CSP/token 桥/亮暗色板）+ turnTail 卡片（含沙箱看门狗）+ toolview 行
preview-worker/  一次性 Bun.WebView 预览（与卡片同一模板：亮/暗双表面截图、console 收集、资源失败）
```

## 已知限制（v1）

- 卡片 iframe `sandbox="allow-scripts"` 且 `connect-src 'none'`：JS 可执行、CDN 资源可加载，但无 fetch/XHR、不能引用本地相对文件
- inline 渲染的 value 会回显 html（meta 投影纯度要求）；大卡片优先 path 模式
- spill 取回假设 dsh-spill-local（locator=本地路径）；其他后端会显示取回指引而非内容
- 无版本浏览 UI（数据在 session 日志，meta.pmr.version 可查）
- preview worker 串行（并发=1），多 agent 并发 preview 排队
