# 后端迁移验收

从仓库根目录用同一提交构建。自动化测试使用临时目录、真实 SQLite、HTTP、WebSocket 与本机 IPC。控制模型输出的测试使用固定 ACP 进程，原生界面验收另行启动桌面 WebView。不得把用户正在使用的数据目录传给测试。

```sh
pnpm build
cargo test --locked --manifest-path crates/Cargo.toml
pnpm test:acp-host
pnpm exec vitest run src/daemon.test.ts src/rust-*.test.ts tests/rust-*.test.ts tests/realtime-path.test.ts tests/project-relink-http.test.ts
pnpm exec playwright test rust-migration rust-submission lan-access.spec --project chromium --workers=2
pnpm --dir desktop test:webview:build
pnpm --dir desktop test:webview
```

## 多端协作与恢复

| 入口                                                                  | 必须观察的结果                                                                                                                               |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [并发启动与提交](../../src/daemon.test.ts)                            | 两个入口同时唤醒，已接受的写入在两端退出后仍能完成。重连后同键只有一次提交。标题冲突、应用偏好合并、待办删除后重试均核对最终状态。           |
| [本机连接与配对](../../crates/web-server/tests/daemon_client.rs)      | 桌面和配对浏览器共享变更。后台休眠再唤醒时，授权只在原入口恢复。Web 不能调用私有系统接口。准备更新期间新任务和未断开的客户端仍阻止后台退出。 |
| [目录与协议](../../src/rust-web-server.test.ts)                       | 同名计划与运行历史分别可查，旧草稿和附件保持归属。检查权限、重连、回放超窗与慢连接释放。仅命中路由无法证明业务行为正确。                     |
| [双端操作](../../tests/e2e/rust-submission.spec.ts)                   | 同一任务的模型变更在另一端可见。并发审批只生效一次。提示词实时更新，过期编辑或删除返回 409，保留草稿。                                       |
| [关联与删除](../../tests/project-relink-http.test.ts)                 | 另一端改名或重新关联目录后，旧弹窗不能覆盖新名称、关联到其他目录或永久删除历史。                                                             |
| [持久回执](../../tests/rust-storage.test.ts)                          | 升级旧版回执后保持原回合。清理七天前的回执或删除任务后，重启重试不会新增回合或重建任务。                                                     |
| [三端增量](../../tests/performance/daemon-stream.performance.test.ts) | 三个入口共享一个 Daemon。传送 2,000 个编号增量，单端中途断网后恢复，逐条验证顺序和最终内容，同时记录在线与补发延迟。                         |
| [原生 WebView](../../desktop/tests/webview/daemon.spec.ts)            | 真实窗口和 Web SDK 复用同一任务，Web 改名同步到窗口，窗口置顶回写浏览器。核对订阅释放、取消、辅助窗口授权和壁纸二进制内容。                  |

## 旧行为与回归入口

旧测试可用 `git show 54221af6^:packages/server/src/文件名` 查阅。下表记录本轮选取的行为，未覆盖旧服务端的全部测试。

| 旧测试                        | 验收结果要求                                                                                       | 当前入口                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| persistent-task-queue.test.ts | 合并旧 SQLite 和桌面文件队列，去重且保序。保存后项、重启和手动发送都不能越过编辑中的队首           | src/rust-migration.test.ts                                    |
| attachment-store.test.ts      | 重启后可读原附件。上传截断后同键可重试，入队响应丢失后同一消息可重放，另一消息不能复用已消费的引用 | src/rust-migration.test.ts、tests/e2e/rust-submission.spec.ts |
| project-file-download.test.ts | 重载历史任务后从消息菜单下载 Agent 写入的文件，核对名称和正文。项目外文件遵守当前授权规则          | tests/e2e/rust-migration.spec.ts、src/rust-web-server.test.ts |
| git-worktree.test.ts          | 中文和空格路径可接续，拒绝其他仓库和失效工作树                                                     | src/rust-web-server.test.ts                                   |

## 真机复测

在内部记录候选版本、环境、起止时间和结果。失败时保留脱敏诊断与复现步骤。不要提交凭据、用户路径或对话正文。未运行的项目标为待验。

1. 在独立测试账户中使用上一版建立项目，保留编辑中的队首、带附件的后续消息和自定义标题规则。关闭应用，备份完整数据目录，保留原路径升级。重启两次，对照消息顺序、附件内容和偏好，解除编辑后确认只发送一次。
2. 在同一台电脑启动桌面应用和 Web 服务，打开同一项目的两个浏览器页面，手机通过局域网配对。让 Agent 连续生成至少三分钟带编号的 Markdown 和代码块。手机锁屏两分钟，另一页观察输出，桌面端同时打开项目。解锁时仍能停止生成，完成后核对各端历史中的编号、末段与附件。关闭一个页面不能中断其他页面。
3. 限速后上传文件，分别在传输中和提交后断网。恢复网络后重试，检查草稿、最终消息和附件数量。让 Agent 生成中文文件名的报告，重启后从历史下载，比较源文件和下载文件的 SHA-256。
4. 在隔离环境分别使用本机 Codex App Server 和已登录的 ACP 智能体，只要求回复一段随机标记。两个入口同时启动，确认同一后台。首个回合已接受时退出所有入口，重新连接后核对唯一回复和原回合 ID。等待无工作时后台退出，再启动并用原键重试，核对仍只有一个回合。真实调用会消耗模型额度。
5. 在 Windows 和 Ubuntu 干净系统上分别安装候选 NSIS 和 DEB。启动后打开含中文和空格的 Git 项目，在关联工作树提交任务，确认写入正确目录。退出再启动，确认任务可接续。发布工作流自动检查安装后的窗口，仍需人工确认交互和任务执行。
