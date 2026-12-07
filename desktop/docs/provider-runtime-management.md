# 桌面 ACP 宿主与智能体运行时分发

## 使用策略

桌面安装包仅内置共享 ACP 宿主（`acp-host`）。应用首次启动会发现本机已安装的官方 ACP Registry 智能体，用户也可在「设置 → ACP → 添加 Agent」中按需安装 Codex、Claude、Google Antigravity、CodeFree O、OpenCode 等智能体。npm 类型的智能体安装需要本机已安装 Node.js / npm，Python 类型需要 `uv`，二进制类型不要求 Node.js。具体架构见[ACP 智能体与运行时架构](../../docs/internals/agent-engines.md)。

应用仅在实际使用时按需启动目标智能体。项目、任务、应用偏好与托管 ACP 运行时保存在 CodeAgent 应用数据目录（`~/.codexly`）；各智能体自身的原生凭据与会话目录由对应适配器消费（例如 Codex 支持 `CODEX_HOME`，Claude 支持 `CLAUDE_CONFIG_DIR`，CodeFree O 使用 `~/.codefree-o` 等）。

## 构建与目录

`pnpm build:desktop-runtime` 根据 Tauri 目标（`CODEXLY_ACP_TARGET` 或 `TAURI_ENV_TARGET_TRIPLE`）用工作区锁定的 Bun 编译 `acp-host` sidecar 并生成资源清单与许可。Tauri 的开发（`beforeDevCommand`）与发布（`beforeBuildCommand`）入口都会自动调用该命令。构建器在暂存目录校验架构、宿主协议版本和 SHA-256 文件摘要，验证通过后再原子发布资源。

```text
desktop/src-tauri/
├── resources/runtime/
│   ├── manifest.json
│   └── licenses/
│       ├── ACP-SDK-LICENSE
│       └── BUN-LICENSE.md
└── binaries/
    └── acp-host-<target>[.exe]
```

ACP 宿主由 Tauri `externalBin` 分发，参与桌面应用签名及 macOS 公证。Windows 便携 ZIP 包含 `CodeAgent.exe`、`acp-host.exe` 和 `runtime/`，需完整解压使用。

## 启动、故障与性能

- 已就绪的智能体复用现有连接。应用按需启动进程，ACP 历史、stdio 帧、输出队列和会话缓存均使用有界预算。
- 宿主资源缺失或损坏时，请重新安装完整的应用包。具体智能体缺失或启动失败时，在「设置 → ACP」检查安装状态、更新或重新安装。
- Windows 安装器按旧安装路径清理升级时仍占用原生程序文件的进程，以便从早期内置运行时版本平滑升级。

## 验证

在仓库根目录执行：

```bash
pnpm test:acp-host
pnpm build:desktop-runtime
node --test tools/desktop-runtime-bundle.test.mjs
cargo test --manifest-path desktop/src-tauri/Cargo.toml --lib acp_runtime --locked
```

宿主测试验证真实编译产物的传输、目录、附件、设置导入和队列重启；真实账号首发和续聊有独立的显式启用测试。布局测试校验当前平台的实际产物与打包内容；跨平台构建与真实启动仍须通过联合发布的质量及原生 WebView 门禁。完整步骤见[联合发布指南](../../docs/operations/releasing.md)。
