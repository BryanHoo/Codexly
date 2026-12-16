# `@codexly/server`

当前公开入口只供 CLI 处理旧数据库、项目目录迁移与启动参数。Web 和移动浏览器由 [Rust Web Server](../../crates/web-server) 交付，桌面通过本地 IPC 调用[共享服务](../../crates/service)。

旧 HTTP 装配与路由仅供原有测试核对行为，生产入口没有兼容监听或回退。迁移范围、现有限制与验证命令见[迁移记录](../../docs/internals/rust-web-server.md)。
