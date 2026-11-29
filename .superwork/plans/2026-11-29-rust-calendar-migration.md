# Feature Implementation Plan

**Goal:** 迁移桌面旧日期依赖，Web、桌面和壁纸统一使用固定 UTC+8。

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md` — 跨平台和性能验证入口。
- `.superwork/spec/desktop/backend/index.md` — 原生后端契约。
- `.superwork/spec/server/backend/index.md` — Web 定时任务边界。

**Architecture:** 桌面日期和时间戳使用 Jiff。沿用现有 RRULE 迭代算法及社区 Jiff 移植，两端日历使用固定 UTC+8。

**Tech Stack:** Rust、Jiff、Cargo、cargo-deny。

## Global Constraints

- 保留旧记录读取、任务预览上限、东八区有效规则、日期边界和快进复杂度。
- 用明确的中文注释解释固定偏移与兼容策略。

### Task 1: 保持桌面调度和日期兼容

**Files:**

- Modify: `desktop/src-tauri/Cargo.toml`
- Modify: `desktop/src-tauri/Cargo.lock`
- Create: `desktop/src-tauri/vendor/rrule`
- Modify: `desktop/src-tauri/src/infrastructure/scheduled_tasks.rs`
- Modify: `desktop/src-tauri/src/infrastructure/scheduled_task_seek.rs`
- Modify: `desktop/src-tauri/src/infrastructure/bing_wallpaper.rs`
- Test: `desktop/src-tauri/src/infrastructure/scheduled_tasks_tests.rs`
- Modify: `packages/protocol/src`、`packages/server/src`、`apps/web/src/features/scheduled-tasks`、`desktop/src/features/scheduled-tasks`
- Test: `tests/fixtures/acp-plan-discovery-times.json`、`tests/e2e/app-shell-scheduled-tasks.spec.ts`

**Interfaces:**

- Consumes: `ScheduledTaskSchedule`
- Produces: 原有毫秒时间戳、桌面壁纸日期和错误语义。

**Behavior:**

- 比较旧调度结果，覆盖 COUNT、UNTIL、月末和日历边界。
- 检查所有特性、所有目标平台的解析依赖图，确认旧日期库不参与构建。

**Stop Conditions:**

- 旧东八区规则的结果发生变化时，先定位差异再切换引擎。

- [x] **Task Status:** completed

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked --all-features --lib scheduled_`

Expected: 桌面调度测试通过，兼容性基线一致。

## 验证

- Rust 全特性单测 522 项通过，Clippy 通过，cargo-deny 四项检查通过。
- Web、服务端及协议用例 43 项通过，桌面单元 10 项、浏览器 36 项通过，Web Chromium 端到端 3 项、WebKit 端到端 1 项通过。
- 根与桌面 TypeScript 类型检查、架构检查、桌面代码行数和供应链策略测试通过。所有目标的 Cargo 构建依赖图均无 chrono 和 chrono-tz，Cargo.lock 仍记录 Tauri 间接依赖的未启用可选 chrono。
