# ACP 目录快照与兼容性测试

Web 和桌面共用 [Rust ACP 宿主](../../crates/acp-host/src/main.rs)。[CodeFree O 适配器](../../crates/codefree-o-acp/src/main.rs)通过 [独立 npm 包](../codefree-o-acp/README.md)分发。宿主和适配器都使用 Rust ACP SDK。

本目录保留宿主读取的 [Registry 快照](src/registry-snapshot.json)，以及安装、历史、配置和存储格式的兼容性测试。会话、审批与回合处理的回归测试从 Rust 的 stdio 入口执行。

## HTTP 交付路由（`crates/web-server`）

- 目录与安装：`GET /v1/acp/registry`、`GET /v1/acp/registry/progress`、`POST /v1/acp/registry/{install,remove}`、`PUT /v1/acp/registry/configuration`
- 智能体检查、认证、额度与配置：`GET /v1/acp/agents/:engine`、`GET /v1/acp/agents/:engine/quota`、`GET|POST /v1/acp/agents/:engine/{config-cache,settings-snapshot}`、`GET|PUT|PATCH /v1/acp/agents/:engine/defaults`、`POST /v1/acp/agents/:engine/authenticate`、`POST /v1/acp/agents/:engine/authenticate/elicitation`、`GET|PUT /v1/acp/agents/:engine/providers`、`DELETE /v1/acp/agents/:engine/providers/:providerId`
- 项目与任务会话：`POST /v1/projects/:projectId/acp/:engine/preview`、`GET|PUT /v1/projects/:projectId/tasks/:taskId/acp/config`、`GET .../acp/session`、`POST .../acp/background/cancel`
- ACP 定时计划：`/v1/acp/plans*` 与 WS `/v1/acp/plans/events`（待迁移，见[迁移记录](../../docs/internals/rust-web-server.md)）

所有写接口沿用配对认证与 `Idempotency-Key` 校验，原始布尔值不做隐式类型转换。

## 独立宿主与桌面打包

- `pnpm test:acp-host`：编译真实 `acp-host` 并验证传输、目录回调、附件、队列恢复与协议边界。
- `pnpm build:desktop-runtime`：按 Tauri 目标（`CODEXLY_ACP_TARGET` / `TAURI_ENV_TARGET_TRIPLE`）用 Cargo 生成 `desktop/src-tauri/binaries/acp-host-<target>[.exe]` sidecar 与 `desktop/src-tauri/resources/runtime/{manifest.json,licenses/}`。
- `node --test tools/desktop-runtime-bundle.test.mjs`：校验当前平台真实产物、SHA-256 清单与版本输出。

POSIX 平台由 Rust 原生进程守卫注入 Unix 生命周期通道（`CODEXLY_ACP_LIFETIME_SOCKET`），宿主回收或硬退出时自动清理子进程组；Windows 使用原生 Job Object。

## 旧设置的只读导入

`AcpSettingsStore` 支持注入只读的 `AcpLegacySettingsSource`，在尚未存在 ACP 私有配置时于冷启动前采集一次旧版应用配置（单文件上限 512 KiB，原文件逐字节保留）。已有 ACP 显式配置后不再重读或覆盖，且不解析或改写厂商原生凭据文件。

## 验证命令

```sh
pnpm exec vitest run packages/provider-acp/src
pnpm exec tsc -b packages/provider-acp --pretty false
cargo test --locked --manifest-path crates/Cargo.toml -p acp-host -p codefree-o-acp
CODEXLY_REGISTRY_RELEASE_TEST=1 pnpm exec vitest run packages/provider-acp/src/agent-installer.test.ts packages/provider-acp/src/registry-release.test.ts
```

真实目录安装测试默认关闭，可通过上面的环境变量启用。更多架构约束与协议边界见[ACP 智能体与运行时架构](../../docs/internals/agent-engines.md)与[ACP 协议接入覆盖](../../docs/internals/acp-integration-audit.md)。
