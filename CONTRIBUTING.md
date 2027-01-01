# 贡献指南

本仓库同时维护桌面应用、Web 服务与移动浏览器界面，使用同一套 SDK 和 Rust Daemon，通过共享 Rust 宿主连接 Codex App Server 与 ACP 智能体。用户入口见[产品首页](README.md)和[文档导航](docs/README.md)。

## 开发与验证

Web 服务、ACP 和桌面端均需 Rust 1.101.0 或更高版本。使用 rustup 时，仓库根目录的 [rust-toolchain.toml](rust-toolchain.toml) 会统一选择编译器、Clippy 和 rustfmt。

```bash
pnpm install --frozen-lockfile
pnpm check
```

在仓库根目录安装一次即可为 Web 与桌面端建立依赖；桌面端检查在 `desktop/` 运行 `pnpm check`。

### 桌面端开发与构建

桌面端额外需要安装对应平台的 [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)（Linux 自启动测试另需 `desktop-file-utils` 与 `libglib2.0-bin`）。

```bash
cd desktop
pnpm tauri dev          # 开发启动（自动运行 pnpm build:desktop-runtime 准备 ACP 宿主）
pnpm check:web          # 前端类型、lint、单测、源码行数（<=500 行）与 Chunk 预算
pnpm check:rust         # Rust 检查、单测与 Release 性能基线
pnpm check              # 桌面完整检查
pnpm tauri:local        # 本地无签名测试打包（跳过自动更新产物，无需 TAURI_SIGNING_PRIVATE_KEY）
```

正式签名构建使用 `pnpm tauri build`（需配置匹配更新公钥的 `TAURI_SIGNING_PRIVATE_KEY`）。macOS 仅支持 Modern（最低 14.5，Apple Silicon / Intel），固定 `MACOSX_DEPLOYMENT_TARGET=14.5` 与 `CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP=false`，可用 `pnpm test:macos-build-output` 校验输出。Windows 便携版须保持主程序、同级 `codexly-daemon.exe`、`acp-host.exe` 与 `runtime/` 目录完整。

日常开发可运行 `pnpm check:changed`。它以 `origin/main` 与当前分支的合并基点为基准，并纳入暂存、未暂存和未跟踪文件。没有 `origin/main` 时以 `HEAD` 为基准。可用 `pnpm check:changed <ref>` 指定基准，或加 `--dry-run` 查看选择结果。

增量检查包含受影响项目和下游的类型检查、变更源码的 lint、同目录同名前缀的单元测试，以及 Knip 的未引用文件检查。桌面 Rust 变更会触发 `cargo check`。修改自动标题、提交说明或提示词优化时，可运行 `pnpm eval:prompts`，模型评测步骤见 [Prompt 离线评测](evals/README.md)。

提交前必须通过 `pnpm check`。涉及[共享 Rust 后端](docs/internals/rust-backend-architecture.md)时，在根目录执行 `cargo test --locked --manifest-path crates/Cargo.toml` 和 `pnpm test:acp-host`。涉及浏览器工作流时，另行运行：

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

## 变更要求

- 遵守 [.superwork/spec/guides/index.md](.superwork/spec/guides/index.md) 及变更所属层的规范。
- 只在实际使用依赖的 Workspace 包中声明依赖。
- 公共协议变更必须同步更新 Schema、契约测试和 `CHANGELOG.md`。
- 不提交构建产物、覆盖率报告、本地配置或 Secret。
- 功能、修复与文档同时考虑桌面、电脑 Web 和移动浏览器，共用逻辑优先放入共享包。根据 Codex 原生接口或 ACP 握手公布的能力决定功能入口。

## 文档职责

- `README.md` 是面向最终用户的中文 GitHub 首页，`README.en.md` 为对应英文版，仅介绍产品能力与快速开始，并同步链接其他架构、开发与原理文档。
- `docs/README.md` 是文档总索引，按受众分为三类：`docs/user/` 只面向最终用户写安装、操作说明和行为边界，不出现内部实现或开发命令；`docs/internals/` 记录跨端契约、存储规则、性能预算与实现陷阱；`docs/operations/` 存放维护者的发布、崩溃诊断与性能基线手册。桌面端不再单独维护重复的 README 或 `desktop/docs/`。
- `CHANGELOG.md` 面向产品使用者，通常每版 3–6 条、每条一句，合并同类变化；保留核心功能、重要修复与兼容限制，工程细节和操作步骤放专项文档。
- 改写更新日志时保留版本标题、日期、版本顺序与对比链接；旧版安装要求和发布状态按当时事实记录，不套用当前功能。具体写法见[发布指南](docs/operations/releasing.md#更新日志写法)。
- 文档只维护当前安装、使用、开发与验证所需的信息；历史升级评估、过程记录和测试结果从 Git 历史追溯。`package.json` 的发布清单默认包含 `docs/README.md`、`docs/user` 与产品截图，新增其他随包文档或截图时同步检查。
- `.superwork/spec/**` 维护当前工程约束；PRD 和计划用于正在执行的工作，完成后及时清理，长期约束归入工程规范。
- 优先链接事实来源，避免复制实现细节、版本号和检查清单。
- 按最小暴露原则公开文档与证据：仅保留安装、使用、开发和验证所需的信息。示例使用占位值；不提交个人目录、账户或证书标识、内部地址、任务记录及未经脱敏的日志或截图。
- 原始诊断材料仅保存在 Git 忽略的本地目录；公开性能证据保留测量条件、指标与限制，并匿名化进程标识等无关信息。

发布流程见 [docs/operations/releasing.md](docs/operations/releasing.md)。

## 提交信息

使用 Conventional Commits：`<type>(<scope>): <subject>`。必须提供 `scope`，`subject` 使用简体中文祈使句，首行不超过 72 个字符。
