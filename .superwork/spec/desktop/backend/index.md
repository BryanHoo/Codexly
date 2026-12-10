# 桌面 Rust 后端

## 位置与职责

`desktop/src-tauri/src/application` 定义应用命令和用例，`domain` 定义领域边界，`infrastructure` 承载引擎、存储和系统适配；`lib.rs`、`main.rs` 负责运行装配。`desktop/src-tauri/native` 包含平台原生辅助 crate。

## 契约与检查项

- [ ] Tauri 命令、事件、前端 `platform/tauri` 与 `protocol` 的请求 / 响应保持一致；权限随能力配置维护，不让界面绕过路径或操作校验。
- [ ] 同机应用数据位于 `~/.codexly`，遵循共享 Protocol 的目录 Schema、迁移和用量 SQL；参照 [本地目录与任务](../../../../docs/internals/local-catalog.md)。
- [ ] 各 Agent 使用共享 TypeScript ACP 适配器的 stdio 宿主，配置、身份和能力由各连接维护。资源布局见 [ACP 宿主分发](../../../../docs/internals/agent-engines.md#桌面宿主分发)。
- [ ] 共享宿主的实时事件经 Tauri Channel 发布时，按原生任务创建规则校验 `provider` 并保留合法引擎 ID，包括第三方 `acp-*`。缺省或无效值沿用 Claude 回退。回归入口为 `state_catalog.rs` 的原生事件身份测试。
- [ ] 文件、进程、终端与生命周期操作保持有界，取消和退出释放资源；遵守 Cargo 的 `unsafe_code = "forbid"` 与平台条件编译。
- [ ] Windows 超过 20,000 条暂存与未暂存变更时，Git 行数统计按两侧顺序读取，避免同一 index/blob 的并发磁盘争用；保留每个命令 30 秒超时，小清单与其他平台仍并行。用 `performance_baseline_large_git_status_pages` 的 10k/50k/100k 清单验证，不能通过放宽超时掩盖回归。
- [ ] 执行 `pnpm --dir desktop check:rust`：格式检查、Clippy、全特性测试及 Release 性能基线；平台专属功能在 macOS / Windows / Ubuntu 对应环境验证。
- [ ] 协议、ACL 和打包变化同时执行 `pnpm --dir desktop check:web` 中的 Tauri 约束检查；完整门槛 `pnpm --dir desktop check` 还包含版本与供应链检查。

构建环境与本地打包命令以 [贡献指南（桌面端开发与构建）](../../../../CONTRIBUTING.md#桌面端开发与构建) 为准。

## 运行中会话的快照边界

- Codex 历史读取与实时事件并行时，必须在读取开始前观察目标任务的修订号，并在同一 Runtime 临界区校验修订号、运行时代次及捕获 checkpoint；发生冲突的旧正文不能带着最新事件序号返回，否则会吞掉文字完成和工具开始事件。
- 每轮首个 `message.delta` 会通过 `assistant_reply_started` 触发 `ProjectProvider` 的标题元数据同步，读取并回写聊天快照。分屏保持挂载、直接发送新消息时同样会触发该读取；验证快照竞争不能只覆盖打开或切回会话。
- 复用 Web 的有限重读原则：冲突最多重新读取一次，持续冲突返回 `TASK_SNAPSHOT_BUSY`，保留实时订阅；其他任务的输出不能导致目标任务重读。观察者只保存有界计数，不复制聊天正文，取消请求后释放观察者。
- 回归入口为 `state_snapshot_tests.rs`（补齐正文、持续输出、其他任务及取消清理）、`state_skill_snapshot_tests.rs`（换代保护）及 `task-timeline-streaming.browser.test.tsx`（文字接命令、双分屏不导航发送及首字快照同步，Chromium / WebKit）。

## 系统通知资源

- macOS 使用 UserNotifications delegate，禁止主线程查询或轮询 `deliveredNotifications`；Windows 使用可撤销的 WinRT 事件；Linux 使用异步 D-Bus 信号，不为每条通知占用阻塞线程。
- 所有类型的通知发送后返回；审批及待回答状态由任务领域管理。按任务替换，最多 64 条活跃观察资源，24 小时兜底回收；已读、禁用通知、同一请求处理完毕和退出都释放资源。
- 禁用与通知登记使用同一锁，禁止已在途的旧事件重新投递；过期请求只撤销相同身份，不能移除新问题的提醒。Windows 横幅超时不等于用户清除，仍保留通知中心点击能力。
- 回归入口：`notification_delivery::tests`、`notification_commands::tests`、`system-notification-lifecycle.test.ts`。跨平台通知点击和系统权限需对应系统验收。

## 崩溃与进程诊断

- 桌面故障必须同时考虑 Rust、前端、WebView 和引擎进程；panic hook 不能代替 Windows 原生进程观察。Windows 以独立进程阻塞等待宿主退出，保留原始退出码；观察器未附着、整个进程树被终止或断电时不承诺最终事件。
- 非 JSON stderr 必须保留脱敏限量样本与丢弃计数；引擎退出时排空 stderr，记录真实退出码/Unix 信号。EOF 清理可能先于进程结束，不能用立即 kill 覆盖故障码。
- 应急文件绕过普通 logger，容量有界；panic 路径不能等待 logger 或重入其锁。任务打开记录关联身份与结果，不逐 token 记录正文。WebView 页面重载不能累计监听，窗口销毁释放 COM 资源。
- 原生故障文件自动进入既有诊断导出，保持大小限制；不能自动上传原始 dump 或声称可以完整脱敏任意业务错误文本。运维依据与 Windows 故障注入步骤见 [桌面崩溃诊断](../../../../docs/operations/desktop-crash-diagnostics.md)。
- 验证覆盖独立子进程无析构退出后的持久化、轮转、stderr 脱敏限量、退出状态和 ZIP 内容；Windows 交叉编译通过不等于真机故障注入通过。

## ACP 分发与 macOS 支持

- 编译后的 ACP 宿主通过有界异步 stdout 写入传递正文、工具更新和回合终态。写入回调确认背压前的帧已送入管道，不能只等待运行时发出 `drain`。回归入口为 `host-output.test.ts` 和 `pnpm test:acp-host`。

- macOS 仅 Modern 14.5 / Safari 17.5，禁止恢复 Legacy 构建、兼容渲染器或独立更新清单。
- 共享 ACP Bun 宿主只能有一份，使用 Tauri externalBin 参与签名 / 公证；资源只携带共享宿主及许可，Agent 按本机发现和用户选择安装。旧版包含引擎的资源清单继续可读。安装后不能用签名前摘要判断签名后的程序损坏。
- 桌面 ACP 宿主使用锁定的 Bun Canary 原生 AOT，构建环境的平台和架构须与目标匹配。CI 在 macOS Apple Silicon / Intel、Windows 与 Ubuntu 运行编译产物的协议及附件 Worker 测试。
- 生产加载必须使用声明 sidecar 布局的清单和应用同级宿主，缺失时明确失败，禁止回退资源目录中的未签名宿主。
- 桌面调度器只加载 ACP 计划。旧版计划和运行记录不参与调度或迁移。

## 应用更新

- 只有带发布工作流构建标记的桌面应用才会后台检查、下载和退出时自动安装。手动检查始终可用。自动下载模式默认在确认退出时安装，重启模式在用户点击「重启并安装」时安装。切换两种自动下载模式时保留已下载的包。也支持仅检查并提醒或手动检查。GitHub 清单与安装包使用现有发布渠道。手动触发的应用内安装依据打包形态判断，macOS 本地打包的 `.app` 也可以手动安装签名更新。调试构建、Windows 便携版和 Linux Deb 使用下载安装包入口。
- 已下载的包经签名校验后保存在进程临时文件中。安装须等终端、ACP 和存储完成清理，取消退出或选择放弃未保存数据时跳过安装。Windows 安装器可结束应用进程，自动退出安装不重新打开应用。实现见 [应用更新运行时](../../../../desktop/src-tauri/src/application/app_update_runtime.rs)，偏好与重启入口见 [桌面浏览器测试](../../../../desktop/tests/browser/app-update-settings.browser.test.tsx)。

## 定时任务日历

- Web 和桌面以固定 UTC+8 解释计划日历，持久化的起点、结束边界和触发时刻使用绝对时间。
- 两端共用 `tests/fixtures/acp-plan-discovery-times.json` 验证 ACP 计划读取和下次执行时刻。桌面调度测试补充月末和包含式结束边界。
