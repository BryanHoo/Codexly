# 桌面原生能力与后台连接

## 位置与职责

`desktop/src-tauri/src/application` 注册原生命令，`infrastructure` 承载窗口、终端、打包资源及系统适配。`lib.rs`、`main.rs` 负责装配。生产依赖只通过 `crates/daemon-client` 与独立后台连接，`crates/shared` 提供无业务状态的值类型、校验和文件工具。

## 契约与检查项

- [ ] Tauri 命令、事件、前端 `platform/tauri` 与 `protocol` 的请求 / 响应保持一致；权限随能力配置维护，不让界面绕过路径或操作校验。
- [ ] 通过 `application/daemon.rs` 发现或启动后台。桌面不执行 SQLite 迁移、智能体分派或定时调度。业务数据由后台按[本地目录与任务](../../../../docs/internals/local-catalog.md)管理。
- [ ] 窗口权限在 `application/daemon_transport.rs` 依据真实 label、方法、路径和资源来源校验。原生系统接口不允许从 Web 访问。文件窗口、桌宠不得获取主窗口的业务权限和订阅能力。
- [ ] 订阅透明传递协议帧，使用 Channel 确认水位限制积压。慢窗口与取消操作只影响自己的连接。[跨端验证](../../../../desktop/tests/webview/daemon.spec.ts)必须使用隔离数据目录与真实私有 IPC。
- [ ] 文件、进程、终端与生命周期操作保持有界，取消和退出释放资源；遵守 Cargo 的 `unsafe_code = "forbid"` 与平台条件编译。

- [ ] 执行 `pnpm --dir desktop check:rust`：格式检查、Clippy、全特性测试及 Release 性能基线；平台专属功能在 macOS / Windows / Ubuntu 对应环境验证。
- [ ] 协议、ACL 和打包变化同时执行 `pnpm --dir desktop check:web` 中的 Tauri 约束检查；完整门槛 `pnpm --dir desktop check` 还包含版本与供应链检查。

构建环境与本地打包命令以 [贡献指南（桌面端开发与构建）](../../../../CONTRIBUTING.md#桌面端开发与构建) 为准。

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

- 宿主通过有界通道输出正文、工具更新和回合终态。通过 `pnpm test:acp-host` 验证编译产物的协议和背压行为。

- macOS 仅 Modern 14.5 / Safari 17.5，禁止恢复 Legacy 构建、兼容渲染器或独立更新清单。
- 分发独立后台和共享 Rust 宿主，各自只打包一份，使用 Tauri `externalBin` 参与签名与公证。安装后不能用签名前摘要判断签名后的程序损坏。布局见[宿主分发](../../../../docs/internals/agent-engines.md#桌面宿主分发)。
- 桌面与 Web 从 `crates/acp-host` 构建目标平台的宿主。CI 在 macOS Apple Silicon / Intel、Windows 与 Ubuntu 运行编译产物的协议、队列和附件测试。
- 生产加载必须使用声明 sidecar 布局的清单和应用同级宿主，缺失时明确失败，禁止回退资源目录中的未签名宿主。


## 应用更新

- 只有带发布工作流构建标记的桌面应用才会后台检查、下载和退出时自动安装。手动检查始终可用。自动下载模式默认在确认退出时安装，重启模式在用户点击「重启并安装」时安装。切换两种自动下载模式时保留已下载的包。也支持仅检查并提醒或手动检查。GitHub 清单与安装包使用现有发布渠道。手动触发的应用内安装依据打包形态判断，macOS 本地打包的 `.app` 也可以手动安装签名更新。调试构建、Windows 便携版和 Linux Deb 使用下载安装包入口。
- 已下载的包经签名校验后保存在进程临时文件中。等待终端和偏好写入收尾，取消退出或放弃未保存数据时跳过安装。[安装前通知后台](../../../../desktop/src-tauri/src/application/app_update_runtime.rs)只能缩短一次空闲计时。若后台仍有连接或工作，Windows 安装器必须在替换被占用的文件前退出，禁止结束该后台的宿主。回归见[更新偏好](../../../../desktop/tests/browser/app-update-settings.browser.test.tsx)。
