# Node 到 Rust 的迁移验收

使用与候选版本相同的提交构建。测试在临时目录创建独立数据库，使用真实 Rust HTTP 服务、WebSocket 和共享 ACP 宿主。外部 Agent 由固定输出的 ACP 进程代替，避免依赖账号和模型响应。

```sh
pnpm build
pnpm exec vitest run src/rust-migration.test.ts src/rust-web-server.test.ts tests/realtime-path.test.ts
pnpm exec playwright test rust-migration rust-submission lan-access.spec --project chromium --workers=2
```

## 旧行为与回归入口

旧测试可用 `git show 54221af6^:packages/server/src/文件名` 查阅。下表记录本轮选取的行为，未覆盖旧服务端的全部测试。

| 旧测试                        | 验收结果要求                                                                                       | 当前入口                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| persistent-task-queue.test.ts | 合并旧 SQLite 和桌面文件队列，去重且保序。保存后项、重启和手动发送都不能越过编辑中的队首           | src/rust-migration.test.ts                                    |
| attachment-store.test.ts      | 重启后可读原附件。上传截断后同键可重试，入队响应丢失后同一消息可重放，另一消息不能复用已消费的引用 | src/rust-migration.test.ts、tests/e2e/rust-submission.spec.ts |
| project-file-download.test.ts | 重载历史任务后从消息菜单下载 Agent 写入的文件，核对名称和正文。项目外文件遵守当前授权规则          | tests/e2e/rust-migration.spec.ts、src/rust-web-server.test.ts |
| git-worktree.test.ts          | 中文和空格路径可接续，拒绝其他仓库和失效工作树                                                     | src/rust-web-server.test.ts                                   |

## 真机复测

记录候选版本、系统与浏览器版本、任务 ID、起止时间和结果。失败时保留脱敏诊断和复现步骤。未运行的项目标为待验。

1. 在独立测试账户中使用上一版建立项目，保留编辑中的队首、带附件的后续消息和自定义标题规则。关闭应用，备份完整数据目录，保留原路径升级。重启两次，对照消息顺序、附件内容和偏好，解除编辑后确认只发送一次。
2. 在同一台电脑启动桌面应用和 Web 服务，打开同一项目的两个浏览器页面，手机通过局域网配对。让 Agent 连续生成至少三分钟带编号的 Markdown 和代码块。手机锁屏两分钟，另一页观察输出，桌面端同时打开项目。解锁时仍能停止生成，完成后核对各端历史中的编号、末段与附件。关闭一个页面不能中断其他页面。
3. 限速后上传文件，分别在传输中和提交后断网。恢复网络后重试，检查草稿、最终消息和附件数量。让 Agent 生成中文文件名的报告，重启后从历史下载，比较源文件和下载文件的 SHA-256。
4. 在 Windows 和 Ubuntu 干净系统上分别安装候选 NSIS 和 DEB。启动后打开含中文和空格的 Git 项目，在关联工作树提交任务，确认写入正确目录。退出再启动，确认任务可接续。发布工作流自动检查安装后的窗口，仍需人工确认交互和任务执行。
