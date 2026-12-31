# Tauri Sidecar Binaries

此目录存放由 `pnpm build:desktop-runtime` 生成、通过 Tauri `externalBin` 打包并参与签名的 Codexly 后台与共享智能体宿主。

- `codexly-daemon-<target-triple>` 和 `acp-host-<target-triple>`（macOS / Linux）
- `codexly-daemon-<target-triple>.exe` 和 `acp-host-<target-triple>.exe`（Windows）

这两个文件由 `tools/build-desktop-runtime.mjs` 使用 Cargo 从 `crates/web-server` 和 `crates/acp-host` 编译生成，属于构建产物，不提交到 Git。

宿主直接连接本机 Codex App Server。Google Antigravity、CodeFree O 等 ACP 智能体优先复用本机安装，也可由用户在「设置 → ACP」按需安装到 `~/.codexly/engines/acp/` 私有目录。详见[桌面 ACP 宿主分发](../../../docs/internals/agent-engines.md#桌面宿主分发)。
