# `@codexly/web`

Codexly 的 Web 与移动浏览器前端单页应用（Vite 8 + React 19），构建产物输出至仓库根目录 `dist/web/`（并经 `tools/precompress-web-assets.mjs` 预压缩生成 `.br` / `.gz` 静态资源），由 `crates/web-server` 托管交付。

浏览器和桌面共用 `@codexly/workbench`、`@codexly/frontend-core` 和 `@codexly/ui`，网络通信统一经 `@codexly/client` 访问本地或局域网服务，并在 `--lan` 模式下提供配对认证门禁。

日常启动、局域网移动访问与打包预算见 [Web 使用指南](../../docs/user/web.md) 与根目录 `package.json` 脚本（`pnpm dev`、`pnpm build`、`pnpm bundle:check`）。
