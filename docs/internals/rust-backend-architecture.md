# Rust 后端架构

Web、移动浏览器和桌面端共用 Rust 服务与[智能体宿主](agent-engines.md)。Codex 直接连接本机 App Server，其他智能体使用 ACP。浏览器访问运行 Web 服务的电脑。桌面通过 Tauri IPC 调用本机服务库，无需启动 HTTP 服务。

## 入口与职责

| 入口                                                | 负责的工作                                                                                                                 |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [npm 启动器](../../src/cli.ts)                      | 定位与主包版本匹配的本机程序，传递命令参数。开发和集成测试通过[管道入口](../../src/rust-web-server.ts)启动隔离实例。       |
| [Web 服务](../../crates/web-server/src)             | 解析 CLI 选项，处理更新、自启动和进程管理。向浏览器提供静态资源、HTTP 与 WebSocket，在入口校验 Host、Origin 和局域网配对。 |
| [桌面应用](../../desktop/src-tauri/src/application) | 按窗口权限分派原生命令，将服务事件交给 WebView。打包时将宿主作为 sidecar 分发。                                            |
| [共享服务](../../crates/service/src)                | 负责 SQLite 迁移和目录、文件与 Git、调度、提交回执、事件和宿主连接。阻塞操作离开异步执行线程。                             |
| [智能体宿主](../../crates/acp-host/src)             | 发现、安装和启动智能体，维护会话、历史、工具调用和辅助生成。通过受限的反向调用访问共享目录。                               |
| [CodeFree O 适配器](../../crates/codefree-o-acp)    | 将 CodeFree O 原生能力适配到 ACP，通过[独立 npm 包](../../packages/codefree-o-acp)分发。                                   |

## 两端共用的操作规则

- 任务目录、置顶、看板和时间线使用[共享查询与缓存](../../packages/ui/src/core/project-task-cache.tsx)。[目录服务](../../crates/service/src/local_catalog/sidebar.rs)按项目推进已完成任务的游标。打开运行记录前后都会确认任务仍属于该项目且未归档。
- 两端通过[同一服务](../../crates/service/src/acp_task_management.rs)过滤批量删除的候选任务。宿主在 SQLite 写事务中复核归档状态和截止时间。项目改名、模型配置、搜索和提示词的长度按 UTF-16 计数。
- 目录标识取自规范化的项目路径，文件搜索和取消都按项目隔离。Web 校验配对、工作区范围和上传标识，桌面校验窗口权限和本地文件授权。授权后的附件使用[同一转换逻辑](../../crates/service/src/workspace/prompt.rs)交给对应智能体。
- 应用偏好共用旧配置读取和迁移顺序。定时计划的校验、预览、运行记录和执行状态共用服务。既有计划保留来源字段，领取和重试时沿用原提交身份，避免重复投递。

## 跨进程一致性

同一数据目录下，取得锁的进程负责启动宿主，其他进程通过本机连接复用。两端各自维护 SQLite 连接和前端事件序号。切换持锁进程时先确认旧宿主退出，再接管和恢复任务。宿主不可用时向调用方报告错误。

- 浏览器与桌面共享[公开协议](../../packages/protocol/src)。[接口基线](rust-backend-inventory.md)由[契约测试](../../tests/rust-backend-contract.test.ts)读取，记录宿主分派、目录操作和事件集合。快照和事件按检查点衔接，重连超出保留窗口时重新同步。
- 两端使用 `~/.codexly/state-v2.sqlite3`。首次升级从旧库只读取得包含已提交 WAL 的快照，保留原库和附件。升级前退出旧实例，避免两个版本分别领取同一任务。目录布局、可见性与旧数据合并见[本地目录与任务](local-catalog.md)。
- 旧队列按消息身份合并，冲突时保留原数据。提交结果未知时保留占用和回执，只在确认未投递后允许重试。计划编辑和领取同时核对定义与状态修订，详见[调度与幂等](scheduled-task-idempotency.md)。

## 验证与分发

在仓库根目录执行以下命令，先构建与当前源码一致的本机程序，再做跨进程验证。

```sh
pnpm install --frozen-lockfile
cargo test --locked --manifest-path crates/Cargo.toml
pnpm build
pnpm test:acp-host
pnpm exec vitest run tests/rust-backend-contract.test.ts src/rust-*.test.ts tests/rust-storage.test.ts
pnpm package:check
```

[迁移验收](../operations/migration-acceptance.md)记录隔离测试与手工验证范围。路由命中只验证入口。发布前还需验证手机锁屏和切网后的事件恢复、弱网上传和历史附件、双端并发领取与重启、真实智能体登录与多轮对话，以及 macOS、Windows、Ubuntu 安装升级和回滚。

平台包与主包必须同版本，桌面与 Web 使用相同的宿主构建入口。按[联合发布流程](../operations/releasing.md)验证适配器、平台包和最终安装物。回滚前先停写，保留升级后的新增数据，核对未决回执与计划。禁止自动覆盖旧库或重放结果未知的提交。
