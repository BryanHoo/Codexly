# ACP Agent 与连接参考

Web（含移动端）与桌面应用统一通过共享 ACP v1 运行时执行智能体。本机检测、添加目录搜索和安装统一覆盖五个精选 Agent（**Codex**、**Claude**、**Google Antigravity**、**CodeFree O**、**OpenCode**）。应用自己的目录保存项目与任务身份，原厂会话 ID 只用于执行、续聊与分支。新聊天可选择任一已启用智能体（已启用 Codex 时默认优先），创建后任务绑定该智能体；切换新聊天的智能体不会修改已有任务。

日常操作参见[首次连接](getting-started.md)、[工作台指南](usage.md)和[Web 局域网接入](web.md)。桌面不自动提供 LAN 服务，手机使用 Web 服务所在机器的账号、工作目录与执行程序。

## 发现、安装与添加

首次启动会在运行服务的电脑上检查五个精选 Agent 的可执行程序，并显示检测和准备进度。找到支持 ACP 的本机程序时，直接复用程序及其原生配置。Codex、Claude 等需要适配器时，Codexly 会自动准备对应的托管适配器。新发现的 Agent 在确认已有账号登录或自定义 API 连接后才会自动启用。用户手动关闭、移除或配置过的 Agent 以保存的选择为准。旧版已登记的非精选 Agent 仍可在设置中管理并用于已有会话。

在首次引导中点击「重新检测」可查找刚安装的本机 Agent。刷新时会重新查找可执行程序，并复用已准备好的适配器。

Web 与桌面共用内置的 **CodeFree O** 条目。检测到本机 CLI 时自动添加；尚未安装时，在「设置 → ACP → 添加 Agent」中选择 CodeFree O 点击「安装」。macOS、Windows 和 Linux 使用同一个固定版本的官方 npm 包（`@srdcloud/codefree-o`），由发布方的安装程序选择 x64 或 ARM64 二进制。凭据和模型配置由 CodeFree O 管理。

在「设置 → ACP → CodeFree O」点击「在浏览器中登录」时，Codexly 会在运行智能体的电脑上自动打开授权页。也可点击设置中的「重新打开授权页」，例如从另一台设备通过 Web 访问时。授权通常会自动回调本地 `127.0.0.1`，仍在等待时可将授权码粘贴回设置。CodeFree O 确认后刷新登录状态。

进入「设置 → ACP → 添加 Agent」，搜索并点击「安装」即可安装精选目录中的 Agent（Codex、Claude、Google Antigravity、CodeFree O、OpenCode）。安装完成后 Agent 默认关闭，完成账号登录或连接自定义 API 后，可在左侧列表中打开启用开关。安装或更新失败时，页面显示失败阶段和已知原因（例如缺少依赖或下载失败），可处理后重试。

首次引导会显示检测数量和正在准备的 Agent。检测结束后可以在引导页安装或连接助手。ACP 设置中没有已安装的助手时，也会直接显示可安装的列表。点击已安装 Agent 的更新按钮后，宿主检查发布版本，发现更高版本时才升级，完成后立即显示新版本。CodeFree O 查询官方 npm 发布版本，本机 CLI 通过 `codefree-o upgrade` 升级，托管安装继续使用 Codexly 的安装目录。如果发送被版本要求拒绝，会话通知会显示 CodeFree O 返回的提示。升级后再次发送会使用新版本继续原会话。下载总量可知时显示百分比，通过 npm 或 uv 安装依赖时显示当前阶段。确认移除后仍可手动安装该 Agent，会话历史、本机 CLI 和共享 uv 缓存会保留。

Google Antigravity 显示宿主当前运行的 CLI 版本。检查更新时读取 Google 对应平台的发布清单，本机安装通过 `agy update` 升级，Codexly 托管安装会校验下载内容再切换到新版本。

目录采用 [ACP Registry](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md) 的内置快照，支持 npm、uv 与当前平台二进制分发：npm 类型需要本机已安装 Node.js / npm，Python 类型需要 `uv`，二进制类型不要求 Node.js。托管安装写入 `~/.codexly/engines/acp/agents/runtimes/` 私有修订目录或 uv 缓存，不修改全局安装。凭据由 Agent 自行管理，安装 Agent 不等同于完成登录。

Agent 程序、认证和原生配置均位于服务电脑。手机或其他电脑通过 Web 访问时，检测和运行的都是服务电脑环境。现有 Codex / Claude 任务身份保持不变，其他 Agent 使用独立 `acp-*` 标识，任务创建后不可直接改投另一个 Agent（如需切换请使用下文的跨智能体接续或新建任务）。

## 连接、认证与设置快照

设置页面根据 ACP 握手公布的认证方式与配置选项显示可用操作，不根据厂商名称猜测能力。供应商（自定义 API）配置仅在 Agent 声明相应接口时提供，支持 OpenAI Responses、OpenAI Chat Completions、Anthropic Messages 与 AWS Bedrock 等协议；未声明时保留原厂配置入口，不伪造连接成功。各个 Agent 独立启动和诊断，一个不可用不会阻止另一个执行。

- **Google Antigravity**：由于其初始化握手在未登录时仍可能返回成功，应用会通过临时后台会话探测登录状态与账号层级（`account` / `external`），探测结束后立即释放会话。
- **配置快照与冷启动缓存**：应用会将脱敏后的启动配置预览（含按模型隔离的选项）和设置快照持久化到 `~/.codexly/engines/acp/`（与当前凭据及配置摘要绑定），冷启动时可直接展示界面并支持携带显式配置发起首轮请求，无需等待实时握手阻塞。

默认配置保存在应用的 ACP 设置目录，更新只影响后续新建会话。当前会话的配置选项来自 `session/new`、`session/resume` 与配置更新响应，原会话续聊保留自身配置。仅返回 `modes` 的 v1 Agent 仍可通过共享会话设置切换模式。应用不会把普通默认值变更回写原厂配置文件；原生全局指令则在「设置 → 全局指令」经用户预览确认后同步写入对应已启用 Agent 的原生指令文件（如 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`~/.config/opencode/AGENTS.md` 等）。

首次会话初始化先保存冻结的配置意图，再绑定原厂会话并应用默认值。配置应用或目录写入失败后，重启沿原会话恢复，不创建替代会话，也不因另一端改变全局默认值而丢失原意图。初始化完成即移除日志内的配置快照。

## 模型、思考强度与上下文窗口

- **模型与思考强度**：工作台中的可用模型来自 ACP 会话公布的 `model` 类别配置选项，思考强度来自 `thought_level`（或对应推理档位）选项，选择范围与默认值完全以当前 Agent 返回结果为准。不再维护独立的旧版模型发现或固定枚举表。
- **附件入口**：ACP 适配器可在模型选项的 `_meta["codexly.dev/attachmentCapabilities"]` 上报 `image` 和 `file` 布尔值。两端只在当前模型对应字段为 `false` 时隐藏该入口，其他值和缺省字段均保留入口。此扩展用于菜单展示，实际附件提交沿用 ACP 发送流程。
- **上下文占用与压缩**：上下文窗口使用量与压缩生命周期状态均由当前 ACP 会话事件实时上报，压缩摘要可按需展开并随历史重放保留。旧版独立的「线程记忆」面板与双引擎固定上下文窗口设置已退役。

## CodeFree O 的 ACP v1 能力

Web、移动浏览器和桌面宿主共用 Codexly 的 CodeFree O 适配器。宿主启动本机 `codefree-o serve`，通过带随机凭据的环回 HTTP 连接调用 CLI，并将原生事件转换为 ACP 更新。普通会话复用连接，带有客户端指定 MCP 服务的会话使用独立进程，关闭时释放。

工作台与 ACP 默认配置提供「审批策略」。逐次审批会显示工具请求。「自动批准待审批操作」与「无需审批」直接回应原生待审批请求，每项授予一次许可。拒绝模式会拒绝待审批操作。CodeFree O 先应用原生权限规则，再将需要审批的操作交给此策略。已有任务的模型与审批设置在选中后立即保存，打开历史任务时读取该会话的设置。文件、网络与进程隔离由 CLI 及运行环境控制。

| 能力       | CodeFree O 的处理方式                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| 会话       | 新建、按工作目录分页列出、加载并重放、恢复、完整分支、关闭和删除。关闭保留原生历史。                                     |
| 模型与模式 | 通过原生 `/config/providers` 与 `/agent` 获取可用模型、模式和推理档位，支持冷启动选模与登录重试。                        |
| 消息与工具 | 支持文本、图片、嵌入资源和资源链接，流式转发回答、推理、工具状态、文件位置和编辑差异。支持取消回合、工具审批和交互提问。 |
| 会话更新   | 转发计划、标题、上下文用量与额度提醒，通过 `/command` 公布原生命令，支持 `/compact`。                                    |
| 会话环境   | ACP 客户端可在请求中传入附加工作目录、stdio MCP 和 HTTP MCP。文件与终端工具由运行 CLI 的服务电脑执行。                   |

能力表描述协议接口。聊天界面通过现有菜单和命令入口使用相应能力，MCP 和附加目录由创建或恢复会话的客户端传入。音频输入、SSE 类型的 MCP、指定消息位置的分支和 OpenCode 私有实验扩展不在此适配器公布的能力内。协议与实现参考 [ACP 能力协商](https://agentclientprotocol.com/protocol/initialization) 和 [OpenCode ACP](https://opencode.ai/docs/acp/)。

## 账号额度

Web 与桌面在输入框下方的「上下文」左侧显示仪表盘图标，点击可查看当前智能体的剩余额度。Codex、Claude 和 CodeFree O 在确认账号登录后显示图标；切换到自定义 API、API Key 或网关时，额度入口和已打开的额度面板会一起隐藏。Codex、Claude 和 CodeFree O 支持 5 小时与周窗口，OpenCode 按其版本和账号返回 Go 窗口及预算，已安装的 GitHub Copilot CLI 也可按账号返回月度配额。账号无订阅或未提供数据时显示对应状态。

第三方 ACP v1 Agent 可在初始化响应的 `agentCapabilities._meta["codexly/account-quota"]` 声明数值 `1`，接入 Codexly 的只读扩展。宿主随后可用空参数调用 `_codexly/account/quota`。响应中的 `fiveHour`、`sevenDay` 为剩余百分比或 `null`，`reason` 为原因代码或 `null`。可选 `meters` 数组支持其他周期，每项包含 `label`、`remaining` 和可选布尔值 `unlimited`。查询无需创建会话。

Antigravity 使用官方 CLI 的 `agy acp` 入口。Codexly 从 ACP 的 `usage_update` 显示当前会话的上下文占用。账号剩余额度可在 Antigravity 客户端查看，当前官方 ACP 不公布该数据。[Google Antigravity ACP 文档](https://antigravity.google/docs/cli/acp/)

## 任务、历史与附件

- **任务分支（Fork）**：在已完成的非后台助手回复上可创建任务分支。如果目标 Agent 支持原生 ACP `session/fork`（含游标支持），宿主直接派生原生分支；否则平稳降级为在首次发消息时注入分支前缀与接续上下文。
- **跨智能体接续**：在已完成回合的聊天中打开模型菜单并选择另一个已启用 Agent，确认「创建并发送」后会新建任务，并将当前提示词与 `接续记录.md` 一起发给目标 Agent。短对话直接随提示词内联发送；长对话直接发送包含原始需求和近期回合的 `接续摘录.md`，并附上完整的 Markdown 聊天记录附件供 Agent 按需读取。附件与本次其他文件共享 50 MiB 额度，历史有缺口或达到额度时会标注，仍可通过「打开来源任务」回查。项目接续任务沿用来源工作目录，桌面临时接续任务使用独立临时目录。
- **子代理会话**：支持 ACP v1 子会话（`subagents`），子代理更新与交互按原生子会话路由，集中在右栏「上下文」的子代理列表与详情弹窗中展示，主时间线保持整洁，并支持取消受支持的后台活动。

项目、任务侧栏和已缓存历史从本地目录读取，不启动模型。原厂历史通过 ACP `session/list` 发现；打开未缓存的旧任务时，通过原 `sessionId` 加载并重放，不重新发送旧问题。发现仅使用官方接口，不解析厂商私有历史文件。

启用 CodeFree O 后，工作台在后台同步可发现的原生会话，并刷新项目任务列表。Codex 历史中的内联图片可随原消息重放。

历史按有界分页加载（每页最多 20 回合 / 4 MiB）。重放只有在位置和正文指纹均匹配时才保留已有回合、消息身份及附件，不猜测相似内容的对应关系。搜索只匹配可见正文，返回精确回合和消息锚点；冷历史搜索使用独立受限连接（最多 4 并发），支持取消并回收迟到连接。近期分页游标可继续读取，历史代际超出保留范围时明确提示刷新。

附件和导出均复核任务、项目与路径归属；宿主只传受控引用。新消息附件随应用历史保存。已有厂商历史能否还原附件内容取决于 Agent 通过 ACP 返回的内容，应用不读取任意资源 URI 来补齐缺失数据。

Web 和桌面共享基于 SQLite 的存储租约协议（`AcpStorageLeases`）。领取与释放通过 owner 比较完成；仅确认原进程不存在后回收死进程锁。超时或未知状态明确失败，避免并发覆盖历史。

正文缓存与原厂会话分开：只有实际握手确认支持 `loadSession` 的会话才允许自动淘汰。同机 Web 与桌面共享 **256 MiB** 的正文缓存容量目标，首次使用及会话释放时按最近访问回收闲置缓存。能力未知的旧记录、仅支持 `session/resume` 或无法重放的历史保守保留。已打开、运行中及正在读取/导出的会话受跨进程租约保护，可暂时超过目标，释放后再回收。因此 256 MiB 不是整个应用目录的硬上限。

应用使用稳定 ACP v1 协议。缓存缺失后通过 ACP `session/load` 重放原厂保留的完整会话，成功响应作为回放边界；重放逐回合处理并等待写盘背压，不将全部正文一次性载入内存。重建最多保留当前及一个旧版本，过期游标明确提示刷新，不重新发送旧问题。

新生成的回答续文、工具输入和输出详情计入正文缓存预算，随正文一并回收；用户上传的文件、图片和文本附件独立保留，永久删除任务时按归属清理。正文回收不会删除原厂会话或任务管理信息。旧版混合仓储中的附件无法可靠区分来源，保守保留；这些旧附件、用户附件、不可重放历史及原厂会话目录不计入可淘汰缓存目标，仍会占用磁盘。

## 当前能力边界

统一支持：新建任务、流式消息与工具事件、工具审批、交互提问与认证问卷、中断、历史读取、原会话续聊、从已完成回复创建任务分支、跨智能体接续、子代理独立会话、原生命令建议、配置选项、附件、持久消息队列、全局搜索、账号额度、辅助文本生成（提交说明 / 自动标题 / 提示词优化）以及 ACP 定时计划。

当前共享能力声明（`packages/protocol/src/acp-capabilities.ts`）保持以下边界：

- `tasks.fork: true`：已支持从已完成回复创建任务分支。
- `turns.steer: false`：运行中引导默认不公布，仅在适配器显式协商安全引导扩展时启用。
- `skills`、`goals`、`turns.review`、`turns.compact`、`feedback.upload`：不公布旧执行器专属入口（若单个智能体如 CodeFree O 通过原生命令提供 `/compact`，可在聊天命令入口触发）。
- 已移除旧版扩展中心（Skills / 插件市场）与内置网络代理配置；应用出站请求统一走直连。

## 桌面分发

`pnpm build:desktop-runtime` 只构建共享 Bun 宿主及许可，不再内置打包 Codex 和 Claude 等具体智能体。宿主作为 Tauri `externalBin`（`binaries/acp-host-<target>[.exe]`）参与签名与公证；各智能体由本机发现或用户在设置中按需安装。

Windows 便携版需保留主程序、`acp-host.exe` 和 `runtime` 元数据目录。macOS 最低支持 14.5（Apple Silicon / Intel）。Web 服务要求 Node.js 24+；桌面只在安装 npm 类型 Agent 时需要本机已安装 Node.js / npm。

## 验证入口

- `CODEXLY_CODEFREE_LIVE=1 pnpm exec vitest run packages/provider-acp/src/codefree-adapter.test.ts`：使用本机已登录的 CodeFree O 验证模型发送、命令、压缩、历史和 MCP（会消耗模型额度）。
- `pnpm test:acp-host`：编译真实 ACP 宿主并验证传输、配置、目录与事件协议。
- `pnpm build:desktop-runtime` 后执行 `node --test tools/desktop-runtime-bundle.test.mjs`：核对目标资源、sidecar 单份布局和本机程序版本。
- `CODEXLY_REAL_RUNTIME_TEST=1 pnpm exec vitest run packages/provider-acp/src/official-agents.test.ts`：隔离环境下验证官方 adapter 握手。
- `CODEXLY_REAL_ACCOUNT_TEST=1 pnpm exec vitest run src/acp-real-history.test.ts`：使用已配置真实账号验证首发和重启续聊（会消耗模型额度）。

本机验证不代替 Windows、Ubuntu、最低 macOS 版本及签名安装包的真机验收。
