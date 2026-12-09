# CLI 与工程工具

## 位置与职责

- `src/cli.ts`、`src/cli-command.ts` 为 CLI 入口，`src/cli-acp-runtime.ts` 装配引擎，`src/cli-shutdown.ts` 负责关闭链路。
- `src/autostart` 与 `src/lan-access.ts` 处理系统启动和 LAN 访问；`tools` 承载构建、协议、包内容和联合发布校验。
- 根发布包为 `@bryanhu/codexly`，CLI 产物是 `dist/cli.js`；Web 构建交给 `apps/web`。事实来源为根 `package.json` 与 [贡献指南](../../../../CONTRIBUTING.md)。

## 契约与检查项

- [ ] 引擎通过 ACP 按需启动；启动 Web 服务时仅装配共享运行时。清理服务、Worker 与子进程时保持可重复关闭。
- [ ] Web 更新的版本元数据优先查询 npm 官方源，镜像仅在官方不可达时兜底，不能用镜像探测速度判定版本新旧。包体和依赖下载仍按速度选源并保留切源、备份与回滚；回归入口为 `src/app-update-registry.test.ts`。
- [ ] CLI 启动时的更新检查与安装询问只对带发布工作流构建标记的包启用。本地构建直接启动，回归入口为 `src/cli-command-update.test.ts`。
- [ ] 依赖仅声明在实际使用的 Workspace 包；Bun 用于编译桌面宿主，包管理器沿用 pnpm。
- [ ] npm 包保留 Web 原始资源及 Brotli、gzip 副本。Vite 清单仅供构建阶段的体积检查读取，由 `pnpm package:check` 校验发布内容。
- [ ] 使用仓库相对路径和明确的中文边界注释，不提交本机配置或未脱敏日志。
- [ ] 日常测试允许 `CHANGELOG.md` 的 `Unreleased` 保留开发记录；发布说明只提取指定版本，继续校验版本标题、日期和非空正文。Web 与桌面联合版本校验由 `tools/joint-release.mjs` 执行，回归入口为 `tests/release-notes.test.ts` 和 `pnpm test:release`。
- [ ] Web 与桌面预发行共享版本号，npm 使用 `beta` 标签，GitHub 标为预发行版。以官方 Registry 的目标版本、对应的 `latest` 或 `beta` 标签与可下载 tarball 校验为准，同时核对公开 GitHub 安装包和更新清单。等待处理期间保留原版本和 Git 标签，详见[联合发布](../../../../docs/operations/releasing.md)。
- [ ] 执行 `pnpm test`、`pnpm typecheck` 与相关 tools 用例；发布内容检查依次运行 `pnpm build`、`pnpm bundle:check`、`pnpm package:check`。完整门槛为 `pnpm check`。
- [ ] 桌面浏览器 CI 仅允许对无失败断言且有有效报告的单一连接中断重启进程一次；其他失败不得自动恢复。完整重跑成功才能放行，恢复成功也上传两次日志与报告。入口为 `desktop/scripts/run-browser-ci.mjs`，进程级回归为同目录 `run-browser-ci.test.mjs`，排障见[联合发布](../../../../docs/operations/releasing.md)。

相关规范：[跨层契约](../../guides/cross-layer-thinking-guide.md)、[联合发布](../../../../docs/operations/releasing.md)。
