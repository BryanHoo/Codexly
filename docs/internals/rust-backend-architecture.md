# Rust 后端架构

同一用户数据目录由一个独立 Rust Daemon 管理。桌面、Web 和移动浏览器连接这个进程，关闭窗口、停掉 Web 入口或退出桌面应用都不会结束已接受的智能体任务。Codex 由[共享宿主](agent-engines.md)直连本机 Codex App Server，其他智能体使用 ACP。

进程分工参考 [Helmr 的桌面依赖](https://github.com/num-scope/helmr/blob/5d1ae60dcd352b91992231e33071f570d1b8c381/Cargo.toml)、[helmr-core 本机客户端](https://github.com/num-scope/helmr-core/blob/7db722117846cb7e45cc45372e5bbe9a36505c68/crates/client/src/lib.rs)和[守护进程入口](https://github.com/num-scope/helmr-core/blob/7db722117846cb7e45cc45372e5bbe9a36505c68/crates/daemon/src/main.rs)。Codexly 沿用已有的 Axum 路由、HTTP 与 WebSocket 契约、SQLite 和宿主实现。Web 平台包的可执行文件以 `--daemon` 启动独立后台，桌面签名分发同一程序，文件名为 `codexly-daemon`。

## 请求经过哪些层

| 层                                                                                  | 责任                                                                                                                                                           |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [共享工作台](../../packages/workbench/src)和[界面组件](../../packages/ui/src)       | 展示任务、编辑队列、审批、查看文件、操作 Git 和计划。通过宿主接口调用原生呈现能力。                                                                            |
| [客户端 SDK](../../packages/client/src)                                             | `CodexlyClient` 和事件订阅统一处理[协议](../../packages/protocol/src)、回执、请求取消、快照和重连。桌面注入本地传输，业务调用与浏览器一致。                    |
| [Web 入口](../../crates/web-server/src/gateway.rs)                                  | [npm 启动器](../../src/cli.ts)定位平台程序。每个入口保留自己的端口及访问策略，转发原始连接与真实对端地址。只在交付首字节前重连。                               |
| [Tauri](../../desktop/src-tauri/src/application/daemon_transport.rs)                | 按实际窗口、方法和路径授权，接入私有 IPC。负责窗口、系统通知、托盘、桌宠、原生选择器、终端、应用更新等系统能力。生产程序不链接业务数据库和调度器。             |
| [Daemon](../../crates/web-server/src/daemon.rs)和[服务库](../../crates/service/src) | 执行配对、鉴权、迁移、读写、调度、幂等控制和事件投影。只在此进程启动目录观察器、上传回收和计划循环。                                                           |
| [智能体宿主](../../crates/acp-host/src)                                             | 由 Daemon 按需启动。负责发现与安装智能体、会话、历史、工具调用和辅助生成。通过受限反向调用访问目录。[CodeFree O 适配器](../../crates/codefree-o-acp)单独分发。 |

## 所有权与退出

1. [本机连接库](../../crates/daemon-client/src/lib.rs)用 `.daemon-start.lock` 串行处理并发启动，最多等待 45 秒。后台持有 `.daemon.lock` 和旧版宿主锁 `.acp-owner-rust-v1-db2` 后才能迁移、恢复中断任务和统一计划。启动失败不得按 PID 或端点时间强行接管。
2. 后台准备完成后原子发布 `.daemon-endpoint`。Unix 使用私有套接字，Windows 使用本地命名管道。双方核验随机凭据和协议版本，发现文件只供同一用户使用。连接库验证服务端后才传递客户端凭据与配置。私有能力不监听 TCP，也不把凭据交给 WebView。
3. 每个 Web 入口单独注册。后台按入口校验 Host、Origin、配对、工作区范围和文件授权。辅助窗口只得到[允许的操作](rust-backend-inventory.md#桌面命令与窗口权限)。调度按计划保存的工作区执行，不继承第一个启动者的入口权限。
4. [空闲判断](../../crates/service/src/local_catalog/mod.rs)在最后一条连接或在途写入结束、后台进度停止后等待两分钟，复核连接代次、宿主工作、活动任务、标题领取、计划领取、完成意图和仍可执行的未来计划。读库失败或有新活动时继续运行。只等用户处理的编辑项和未知提交不会永久阻止退出。安装更新可在 30 秒内跳过一次等待，仍须通过所有复核。
5. 退出时先撤下端点，等宿主和调度循环收尾后释放锁。Web 入口可继续监听，原入口在正常休眠时保留配对状态，下次收到请求再唤醒后台。未发送数据的预连接不会触发唤醒。入口注销或撤销配对仍使相应授权失效。

## 本机与局域网入口

- [桌面入口管理器](../../desktop/src-tauri/src/application/web_access.rs)只在主窗口启用 Web 时启动随包的 `codexly-daemon --desktop-web`。进程通过继承的匿名管道取得启动配置与独立的 `web/` 资源根目录，管道关闭时退出。主窗口收起到托盘时保留服务，实际退出时等待入口关闭。默认不启动监听进程。
- [网关](../../crates/web-server/src/gateway.rs)为本机和 LAN 分配独立端口。两个入口各自注册，共用业务后台。LAN 端口始终要求配对。在 macOS 上，LAN 还需持有同端口的回环监听，防止后启动的本机进程接走该端口的配对请求。
- [入口管理](../../crates/web-server/src/gateway/management.rs)按请求端口和工作区保存普通 CLI 设置。桌面使用自己的文件和独占锁。显式 LAN、登录项及冲突后临时换端口的 CLI 只在本次运行中修改。
- [共享设置页](../../packages/workbench/src/views/web-access-settings.tsx)经客户端 SDK 调用 [Web 访问接口](../../crates/web-server/src/web_access.rs)。本机 HTTP 请求由后台验证实际对端、Host、端口、代理头及同源写入，再通过对应注册连接交给入口进程。Tauri 只允许主窗口经私有管道操作。两种路径串行处理同一份带修订号的状态。持久设置先原子写入，再切换监听。读取状态只返回密钥是否已设。
- 更换密钥或停用 LAN 时断开旧连接并丢弃配对快照。单独修改文件范围时重建连接并保留有效配对。工作区授权、文件访问范围和智能体会话权限分别校验。Web 端的管理请求不经过业务幂等回执或应用偏好同步。

## 多端协作与恢复

- [事件流](../../crates/service/src/events.rs)按项目分配序号，客户端以快照检查点订阅增量。每条连接上报最多 64 个可见任务，按差集增减引用。最后一个视图关闭只释放观察资源。单项目最多保留 16,384 条、4 MiB，所有项目共 32 MiB。断线从已处理序号补发，超窗或无法编码时重新取快照。
- 目录和计划失效通知、任务活动版本、项目事件序号各自独立。后台按访问范围过滤事件。任务通知由后台判定，原生系统和浏览器负责投递。确认已读时只提交看到的终态版本，避免清除其他设备刚产生的结果。
- 用户修改项目名称或根目录、移除项目、修改任务、项目待办、提示词、队列、计划或文件时，后台按对象核对预期版本、旧值或内容摘要。冲突后重新读取。普通写入离开请求生命周期执行，客户端丢失响应后用原键核对。[调度与幂等](scheduled-task-idempotency.md)区分进程内回执、持久提交和不能重放的未知结果。
- [本地目录与任务](local-catalog.md)说明旧库只读快照、附件、计划分区合并和历史回执。设备外观和未发送的本地输入按设备保留。切换版本前应停止写入并核对未决提交，不能用旧库覆盖升级后的新增数据。

## 验证与分发

验证[接口基线](rust-backend-inventory.md)、[隔离迁移与多端协作](../operations/migration-acceptance.md)和[性能基线](../operations/performance-baseline.md)。按[联合发布流程](../operations/releasing.md)检查 npm 平台包、桌面两个 sidecar 及安装升级。跨平台的安装、权限和进程生命周期须在对应系统上验收。
