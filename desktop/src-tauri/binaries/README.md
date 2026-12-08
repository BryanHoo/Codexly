# Tauri Sidecar Binaries

此目录存放由 `pnpm build:desktop-runtime` 生成、通过 Tauri `externalBin` 打包并参与签名的 Codexly 共享 ACP 宿主二进制：

- `acp-host-<target-triple>`（macOS / Linux）
- `acp-host-<target-triple>.exe`（Windows）

该二进制由 `tools/build-acp-host.mjs` 使用工作区锁定的 Bun 将 `packages/provider-acp/src/main.ts`（含内嵌历史附件 Worker）编译生成，属于构建产物，不提交到 Git。

Codex、Claude、CodeFree O、OpenCode、Antigravity 等具体 ACP 智能体**不**存放于此目录，也不作为 Tauri sidecar 随安装包分发，而是在运行时优先复用本机安装或由用户在「设置 → ACP」按需安装到 `~/.codexly/engines/acp/` 私有目录。详见[桌面 ACP 宿主分发](../../../docs/internals/agent-engines.md#桌面宿主分发)。
