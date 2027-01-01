# 智能体与运行时架构

面向维护者，记录共享 Rust 宿主的发现与托管边界、握手探测、CodeFree O 适配、账号额度扩展、存储租约与缓存回收、能力声明和验证入口。面向最终用户的安装与操作步骤见[连接与使用 ACP 智能体](../user/agents.md)。

Web（含移动端）与桌面应用共用同一个 Rust 宿主实现。应用自有目录维护项目与任务身份，原厂会话 ID 只用于执行、续聊、重放与分支；新建任务可选择任一已启用智能体（已启用 Codex 时默认优先），任务创建后绑定该智能体，Codex 使用 `codex` 标识，其余智能体使用独立 `acp-*` 标识。

## Codex App Server

宿主按保存的引擎 ID 路由。`codex` 始终走 [App Server](https://developers.openai.com/codex/app-server/) 的 stdio 传输，其他智能体继续走 ACP v1。Web、移动浏览器和桌面端共用这条服务端路径。`acp-host`、`runtime: "acp"`、`acpSession`、`acp.*` 和 `engines/acp` 目录沿用 Codexly 现有接口和存储约定。已有任务无需改 ID、复制历史或迁移数据库。

- [启动解析](../../crates/acp-host/src/agents/repair.rs)优先使用有效的 `CODEX_PATH`。可以指定绝对路径或程序名，程序名只在 `PATH` 中的绝对目录下查找。旧托管登记可复用同一修订内校验通过的官方 CLI，缺失时通过托管安装修复。旧的手动适配器登记从主机上查找 `codex`，找不到时报告命令缺失。解析只修改启动副本，不运行旧脚本。
- [原生客户端](../../crates/acp-host/src/agents/codex.rs)逐行读写 JSON，先发送 `initialize` 和 `initialized`，再按请求 ID 匹配响应。服务端请求和通知按线程分派。对话调用 `thread/start`、`thread/resume` 和 `turn/start`。引导核对活动回合，停止使用 `turn/interrupt`。命令、文件、权限、阻塞式问答和 MCP 交互只回复原始请求，子线程需要核实归属。
- 计划模式下，只有用户批准后才通过 `thread/settings/update` 切回默认协作模式，在原线程发起实施回合。权限保持不变。重放时通过客户端消息标识识别实施指令，将其归入原任务回合。
- [异步问答](../../crates/acp-host/src/agents/codex/questions.rs)来自已完成的助手消息。宿主只向原回合发送 `turn/steer`。若服务端明确表示已无活动回合，宿主等该回合成功结束后在同一线程续发。超时或断线不自动重发。
- 设置通过原生账号、配置、模型、权限和技能接口读取。标题、提交说明与提示词优化使用只读临时线程。登录、供应商切换和登出与会话建立互斥，私有凭据留在宿主侧。恢复或分支时优先使用已保存的权限，缺少权限记录时按只读启动。
- [只读重放](../../crates/acp-host/src/agents/connection/app_server/replay.rs)用 `thread/read` 确认身份，按 `thread/turns/list` 分页读取，旧格式一次取回完整回合。全部成功后才发布历史。被其他进程占用的线程保留绑定。只有确认从未发送、没有已保存历史且原生线程明确缺失，才允许重绑。
- [分支与回退](../../crates/acp-host/src/agents/connection/pool/direct/branches.rs)使用原生回合 ID。历史分支要求回复唯一对应一个完整回合的结尾，调用 `thread/fork` 时包含该回合。末轮回退要求分页线程空闲、最近回合与本地记录匹配且无后台终端，调用 `thread/revert` 后等待 `thread/reverted`。回退只作用于会话历史。

## 目录快照、托管运行时与探测

- **精选与官方目录**：本机检测与添加目录覆盖三个精选 Agent（Codex、Google Antigravity、CodeFree O）。内置目录采用 [ACP Registry](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md) 的分发格式，覆盖 npm（需本机 Node.js / npm）与平台二进制两种分发形式。
- **私有托管路径**：托管安装写入 `~/.codexly/engines/acp/agents/runtimes/` 私有修订目录，不改写全局安装。确认移除只清理托管副本，保留历史记录与本机 CLI。
- **按需启动与独立故障域**：应用只为需要执行任务的智能体启动进程；各 Agent 独立启动与诊断，单个连接不可用不阻塞其他 Agent。
- **Google Antigravity 探测**。[官方 `agy acp`](https://antigravity.google/docs/cli/acp/) 未登录时也可能完成握手。没有标准身份状态时，宿主通过限时后台会话确认登录，完成后立即关闭会话。原生会话提供有效的 `_meta.antigravity.tier.id` 时显示账号登录，成功建立会话但缺少档位标识时显示外部凭据。
- **托管版本随 Codexly 发布**。首次安装、重装与修复使用[宿主目录快照](../../crates/acp-host/src/agents/registry-snapshot.json)与 [CodeFree O 包版本](../../packages/codefree-o-acp/package.json)。Antigravity 按 [Google 官方安装脚本](https://antigravity.google/cli/install.sh)使用的六个平台清单核对版本、下载地址和 SHA-512。[Rust 安装器](../../crates/acp-host/src/agents/install.rs)按目录快照中的版本安装 `@openai/codex` 并校验平台可执行文件。桌面质量检查通过[宿主集成测试](../../crates/acp-host/tests/stdio.rs)安装三个精选 Agent 并执行握手。
- **后台准备与重启切换**。Daemon 在取得独占锁时记录时间并传给智能体宿主。宿主只选择此前已完整落盘的配套版本。后台依次准备已启用的旧托管版本，单独持锁并原子写入就绪记录。宿主重建、客户端重启都沿用当前 Daemon 的选版时间，下一次后台启动才切换就绪版本。
- **运行时回收**。启动时若无其他宿主持有运行时共享锁，宿主会保留基础安装、当前选用的版本、待生效的更新和其他登记仍在引用的路径。确认当前版本可用后，宿主将已被取代的版本和可识别的无引用旧 npm 安装移出运行目录，交给后台删除。清理中断后，下次独占启动会继续处理。

## 进程复用与会话隔离

Web、移动浏览器与桌面端共用 [Rust 宿主的进程池](../../crates/acp-host/src/agents/connection/pool.rs)。同一启动配置的并发请求先等一次握手，再核对能力、账号及配置摘要、启动记录和历史供应商路由。ACP 侧只有同时支持单会话关闭以及恢复或加载的连接才能接收其他任务。

- **Codex** 直接启动官方 CLI 的 `codex app-server`。在中立目录启动的进程可跨项目复用，每个线程单独传入工作目录和获授权的附加目录。预览配置或命令无需创建线程。宿主按线程退订，收到 `thread/closed` 后才允许立即恢复。
  - 新建任务沿用 Codex 全局配置中生效的 `model_provider`，宿主不在启动时覆盖它。保存自定义 API 时，若没有配置供应商 ID 或当前使用内置的 `openai`，则写入 `OpenAI`。修改已有自定义 API 的地址或密钥时，保留原 ID 和大小写，更新对应的 `model_providers` 表。
  - 隔离配置与原生目录共用会话、写锁和 SQLite 索引。子进程退出后，宿主先校正会话文件路径，再删除临时目录。恢复历史任务时，只有 Codex 明确要求旧供应商 ID 才单独重试，兼容连接不接收新任务。
- **CodeFree O** 在匹配宿主目录版本的适配器和 CLI 1.13.0 上，从独立临时目录启动。多个项目的普通会话和完整草稿预览可共享适配器及其 `codefree-o serve`。宿主按会话解析模型并核验授权目录。账号、程序或全局配置变化时使用新进程。项目配置变化时，该目录的新会话避开缓存旧配置的进程。CLI 自动补写的默认 `$schema` 不会触发重建。
- **Antigravity 1.6.4** 仅在项目、工作目录、授权的附加目录和启动配置都相同时复用新建及恢复连接。保留原有启动参数，最后一个会话关闭后回收进程。
- **回退** 未满足跨项目共享条件的已识别 CodeFree O 按工作区复用。未验证的 Antigravity 和其他适配器仅复用同项目的恢复和末尾分支连接。ACP 的历史游标分支和冷重放使用独立连接。
- **回收** 按会话 ID 路由通知、审批和取消。关闭后保留 ID 以拒绝迟到的通知，每个进程累计最多接收 64 个根会话。最后一个会话关闭后，每个支持跨项目共享的引擎最多保留一个空闲进程 30 秒。账号或启动配置切换时立即停止分配旧进程。

### Antigravity 的复用边界

在 macOS arm64 上直接连接真实 ACP 进程，给两个临时项目设置内容不同的同名文件和各自的项目命令。Antigravity 能并发读对各自的文件。取消并关闭一个会话后，另一个会话仍能完成。

- **Antigravity 1.6.4** 本机自动发现使用 `agy acp`。从中立目录启动，先打开 B，关闭全部会话，再打开 A，A 的 `available_commands_update` 仍含 B 的项目技能。去掉项目 MCP 和工作流后仍可复现。另测发现，已启动的项目 MCP 在全部会话关闭后仍随进程驻留。
- **Antigravity 的隔离方式**。通过编译后的宿主在 A 项目新建两个会话、B 项目新建一个会话，两个项目分别持有一个 ACP 进程，各自只列出本项目技能。[托管安装](../../crates/acp-host/src/agents/registry-snapshot.json)使用 `acp --process-per-session`，三个会话还会各自启动独立的 Agent 工作进程。

故意给 `session/load` 传入有效的 B 会话 ID 和 A 的工作目录时，默认模式的 `agy acp` 返回了 B 的历史。宿主必须先核对项目、任务、会话 ID 和授权目录，不能依赖原生接口拒绝目录不匹配的请求。

## 配置快照与会话初始化

- ACP Agent 声明 [`session/options`](https://agentclientprotocol.com/protocol/v1/session-config-options#options-before-a-session-exists) 时，读取原始配置、模型目录和空白预览无需创建后台会话。应用默认值、切换选项、获取命令仍使用真实会话。只读查询失败时直接报告错误，避免重复启动会话。
- ACP 切换模型后，宿主按新模型公布的 [ACP 配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options) 设置思考档位。每次成功写入的完整响应取代此前的配置通知，后到的通知继续生效。分支使用 `session/fork` 返回的会话配置，模型和档位可能与来源任务不同。
- **能力驱动设置页**：设置页按宿主从 App Server 或 ACP 取得的认证方式与配置选项渲染，不按厂商名硬编码能力。自定义 API 供应商配置仅在 Agent 声明对应协议时开放（OpenAI Responses、OpenAI Chat Completions、AWS Bedrock 等），未声明时不伪造连接成功。
- **冷启动缓存**：脱敏后的启动配置预览（按模型隔离选项）与设置快照按凭据/配置摘要绑定持久化到 `~/.codexly/engines/acp/`，冷启动可直接渲染界面并携带显式配置发起首轮请求，避免实时握手阻塞。
- **默认配置与原厂文件隔离**：默认配置保存在应用 ACP 设置目录，只影响后续新建会话；已有会话选项来自原生线程或 ACP 会话与配置更新响应，仅返回 `modes` 的 v1 Agent 继续走共享会话设置。普通默认值不回写原厂配置；原生全局指令只在「设置 → 全局指令」经用户预览确认后原子写入对应文件（如 `AGENTS.md`、`GEMINI.md` 等）。
- **首轮冻结配置意图**：首次会话初始化先落盘冻结的配置意图，再绑定原厂会话并应用默认值。配置应用或目录写入失败后，重启沿原会话恢复，不创建替代会话，也不受另一端修改全局默认值影响；初始化完成后移除日志中的配置快照。
- **模型、推理与附件能力扩展**：可用模型和推理档位由宿主统一映射到 `model` 与 `thought_level`（或对应推理选项），不再维护独立模型枚举表。适配器可在模型选项的 `_meta["codexly.dev/attachmentCapabilities"]` 上报 `image` / `file` 布尔值，两端只在对应字段显式为 `false` 时隐藏入口。

## CodeFree O 适配器约束

Web、移动浏览器与桌面宿主通过 stdio 接入独立安装的 [CodeFree O ACP 包](../../packages/codefree-o-acp/README.md)。[Rust 适配器](../../crates/codefree-o-acp/src/main.rs)使用官方 ACP SDK，拉起 `codefree-o serve`，通过带随机凭据的环回 HTTP 通信并将原生事件转换为 ACP 更新。携带客户端指定 MCP 服务的会话使用独立服务进程。

CLI 1.13.0 按工作目录持有 MCP 工具。某目录的最后一个普通会话和在途操作结束 3 秒后，适配器调用 `POST /instance/dispose` 释放该目录。宽限期内重开会撤销原定回收。回收已经开始时，仅同目录的新请求需要等待。

启用 CodeFree O 时，Web 和桌面会在启动后导入历史并预取配置。预取的工作目录为 `engines/acp/config-cache/workspace`，未发消息时也可能短暂看到 `codefree-o serve`。预取取消后，宿主会先关闭输入流，让适配器清理服务。macOS 和 Linux 下，托管服务与适配器共用宿主管理的进程组，生命周期通道断开时一并回收。Windows 使用 Job Object。

模型路由和缓存校验按 CodeFree O 1.13 的配置优先级读取全局配置、`OPENCODE_CONFIG`、工作目录配置、`OPENCODE_CONFIG_DIR` 和内联配置。支持 `codefree.json`、`codefree.jsonc` 以及对应的 `opencode` 文件，禁用项目配置时跳过工作目录。

审批策略在 CodeFree O 原生权限规则之后生效：逐次审批展示待审批请求；「自动批准待审批操作」与「无需审批」为每项待审批请求授予一次许可；拒绝模式直接拒绝。文件、网络与进程隔离由 CLI 及宿主环境负责。

| 能力       | 实现约束                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| 会话       | 新建、按工作目录分页列出、加载重放、恢复、完整分支、关闭和删除；关闭保留原生历史                                       |
| 模型与模式 | 通过原生 `/config/providers` 与 `/agent` 获取模型、模式与推理档位，支持冷启动选模和登录重试                            |
| 消息与工具 | 支持文本、图片、嵌入资源和资源链接，流式转发回答、推理、工具状态、文件位置和编辑差异；支持取消回合、工具审批和交互提问 |
| 子代理     | 客户端声明 `subagents` 后，按原生 `task` 委派转发子会话事件，回放时核对父会话和工作目录，子会话不可用时保留工具回执    |
| 会话更新   | 转发计划、标题、上下文用量和额度提醒，通过 `/command` 公布原生命令，支持 `/compact`                                    |
| 会话环境   | 协议层接受附加工作目录、stdio MCP 和 HTTP MCP；文件与终端工具由运行 CLI 的主机执行                                     |

音频输入、SSE 类型 MCP、指定消息位置的分支不在该适配器公布范围内。协议依据见 [ACP 能力协商](https://agentclientprotocol.com/protocol/initialization)。

## 账号额度扩展协议

第三方 ACP v1 Agent 可在初始化响应的 `agentCapabilities._meta["codexly/account-quota"]` 声明数值 `1`，接入 Codexly 只读额度查询。宿主随后以空参数调用 `_codexly/account/quota`，无需创建会话。响应字段如下：

- `fiveHour`、`sevenDay`：剩余百分比或 `null`。
- 可选的 `fiveHourResetAt`、`sevenDayResetAt` 分别携带对应窗口的刷新时间。
- `reason`：原因代码或 `null`。
- 可选的 `meters` 数组扩展其他周期，每项包含 `label`、`remaining`，并可提供布尔值 `unlimited` 和刷新时间 `resetAt`。
- 可选的 `tier` 为账号等级显示名。可选的 `workdaySchedule` 包含 `startTime`、`endTime`（供应商当地的 `HH:mm`）和 `timeZone`（例如 `Asia/Shanghai`）。CodeFree O 透传其原生额度接口返回的等级和工作日限额时段。

刷新字段接受带时区的 ISO 8601 时间或 `YYYY-MM-DD` 日期。Web 和桌面的额度弹层按本地时区显示时间，仅有日期时保留原日历日。供应商未提供刷新信息时省略该字段。

内置支持 Codex、CodeFree O（5 小时与周窗口）与 GitHub Copilot CLI（月度配额）。底栏只在当前账号有可展示的窗口时出现额度入口，窗口的百分比、重置时间和账号元数据按实际响应展示。卡片支持手动刷新。切换到自定义 API、API Key 或网关时隐藏入口与已打开面板。Antigravity 官方 `agy acp` 当前仅通过 `usage_update` 上报上下文占用，不公布账号剩余额度（[Google Antigravity ACP 文档](https://antigravity.google/docs/cli/acp/)）。

## 历史重放、跨进程租约与缓存淘汰

- **任务分支与跨智能体接续**仅允许从已完成的非后台助手回复创建分支。Codex 通过 `thread/fork` 创建原生分支。ACP 通过 [session/fork](https://agentclientprotocol.com/rfds/session-fork) 复制任务，CodeFree O 和 Antigravity ACP 只在会话末尾显示「复制任务」。跨智能体接续把短对话内联为 `接续记录.md`，长对话发送 `接续摘录.md` 并附完整 Markdown 附件，与其他文件共享 50 MiB 额度。项目接续沿用原工作目录，桌面临时接续使用独立临时目录。
- **子代理会话**按原生会话路由。宿主保留工作状态和可选的 `stopReason`、`errorMessage`，前端依据停止原因区分成功、失败、取消和中断。主对话摘要和右栏树共用委派索引及详情，审批与提问仍通过父任务原有队列处理。
- **Antigravity 子代理**在 `agy acp` 1.6.4 实测中，实时通知和历史回放都只提供了 `invoke_subagent` 的角色和任务，未提供子会话 ID 或独立结果。启动成功时显示「已派发」，父会话的汇总答复留在主对话。同回合启动后的空 `manage_subagents(list)` 查询不单独展示，失败或带结果的查询仍可查看。
- **目录与重放边界**：项目、任务侧栏与已缓存历史直接读本地目录，不启动模型。Codex 通过 `thread/list` 发现原生历史，ACP 通过 `session/list` 发现并用 `session/load` 重放。加载历史不会重新发送旧问题。历史按有界页读取（每页最多 20 回合 / 4 MiB）；重放只有在位置和正文指纹同时匹配时才复用已有回合、消息身份与附件。冷历史搜索使用独立受限连接（最多 4 并发），支持取消并回收迟到连接。
- **跨进程租约（`AcpStorageLeases`）**：Web 与桌面共用 SQLite 租约协议，领取与释放按 owner 校验，只在确认原进程退出后回收死进程锁；超时或未知状态直接失败，防止并发覆盖历史。
- **256 MiB 正文缓存目标**：同机 Web 与桌面共享 256 MiB 可淘汰正文缓存目标，只淘汰可重放的闲置会话，包括 Codex 原生线程和已确认支持 `loadSession` 的 ACP 会话，按最近访问回收。能力未知的旧记录、仅支持 `session/resume` 或不可重放的历史保守保留；已打开、运行中及读取/导出中的会话受租约保护，可短暂超额并在释放后回收。
- **附件与代际边界**：宿主逐回合处理并等待写盘，完整读取成功后发布，重建最多保留当前和一个旧代际，过期游标显式提示刷新。新生成的回答续文和工具详情计入缓存预算；用户上传附件、旧版混合仓储附件、不可重放历史与原厂会话目录不计入可淘汰目标，永久删除任务时按归属清理。
- **附件导出副本**。预览和系统打开使用独立副本。宿主启动后会在后台检查新旧历史仓储，后续由退订触发，每 24 小时至多再检查一次。仅当副本已满 24 小时、引用有效、原件摘要正确且内容逐字节相同时才删除副本。下次访问由宿主重新校验授权并按需导出。

## 共享能力声明边界

`packages/protocol/src/acp-capabilities.ts` 维护当前共享能力开关：

- `tasks.fork: true`：启用从已完成回复创建任务分支。
- `turns.steer: false`：两端根据当前连接的 `acpSession.canSteer` 开放引导。Codex 通过 `turn/steer` 指定当前回合 ID。内置 CodeFree O 适配器使用协商后的 `_session/steering`。CodeFree O 1.13.0 在原生会话进入 `busy` 后，通过 v1 `/session/{id}/message` 和 `noReply: true` 追加输入，核对用户消息回执后确认投递。普通排队仍由宿主在回合结束后续发。内置 [Antigravity ACP](https://antigravity.google/docs/cli/acp/#work-with-the-agent) 在运行中向同一会话再次发送 `session/prompt`，由最新请求接管回合终态。
- `skills`、`goals`、`turns.review`、`turns.compact`、`feedback.upload`：不公布旧执行器专属入口；单个 Agent 如通过原生命令提供 `/compact`，走聊天斜杠命令入口。
- 旧版扩展中心（Skills / 插件市场）与内置网络代理配置已移除，出站请求统一直连。

ACP 接入矩阵见[ACP 协议接入覆盖](./acp-integration-audit.md)。

## 桌面宿主分发

`pnpm build:desktop-runtime` 按 Cargo 锁文件编译 Rust Daemon 和共享宿主，并附带对应许可证。指定 Tauri 目标（`CODEXLY_ACP_TARGET` 或 `TAURI_ENV_TARGET_TRIPLE`）时，构建环境的平台和架构必须与目标一致。两个程序作为 Tauri `externalBin` 参与签名与公证。运行时清单额外校验 `acp-host` 的 SHA-256。构建脚本原子发布可执行文件。

```text
desktop/src-tauri/
├── resources/runtime/
│   ├── manifest.json
│   └── licenses/
│       ├── Apache-2.0
│       └── Codexly-MIT
└── binaries/
    ├── acp-host-<target>[.exe]
    └── codexly-daemon-<target>[.exe]
```

Windows 便携版必须保持主程序、`codexly-daemon.exe`、`acp-host.exe` 与 `runtime/` 目录同级完整；macOS 最低支持 14.5（Apple Silicon / Intel）。各智能体由本机发现或在「设置 → ACP」按需安装到 `~/.codexly/engines/acp/`。

## 验证入口

- 运行 `CODEXLY_TEST_CODEX="$(command -v codex)" cargo test --locked --manifest-path crates/Cargo.toml -p acp-host --test stdio local_codex_process_reuse_and_release -- --ignored --exact`，在隔离目录验证已安装 CLI 的跨项目复用、恢复与空闲退出。该测试不向模型发消息。
- 运行 `cargo test --locked --manifest-path crates/Cargo.toml -p codefree-o-acp`，使用本地模拟服务验证适配器与 SDK 的 stdio 交互。
- 运行 `cargo test --locked --manifest-path crates/Cargo.toml -p codefree-o-acp --test stdio -- --ignored live_codefree_session`，用已登录的 CLI 验证发送、历史回放与分支，会消耗模型额度。测试从 PATH 查找 `codefree-o`，也可用 `CODEFREE_O_PATH` 指定原生程序。
- 运行 `pnpm test:acp-host` 编译共享宿主，验证传输、配置、目录与事件协议。
- `pnpm build:desktop-runtime` 后执行 `node --test tools/desktop-runtime-bundle.test.mjs` 与 `cargo test --manifest-path desktop/src-tauri/Cargo.toml --lib acp_runtime --locked`：校验目标资源、两个 sidecar 的布局与原生宿主接线。
- 运行 `cargo test --locked --manifest-path crates/Cargo.toml -p acp-host --test stdio -- --ignored registry_install_and_handshake --test-threads=1`，验证隔离安装与真实握手。

本机验证不替代 Windows、Ubuntu、最低 macOS 版本及签名安装包的真机验收。
