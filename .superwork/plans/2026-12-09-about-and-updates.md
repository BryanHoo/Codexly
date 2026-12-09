# Feature Implementation Plan

**Goal:** 重排双端关于页，支持桌面自动下载和退出安装。

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md`
- `.superwork/spec/ui/shared/index.md`
- `.superwork/spec/web/frontend/index.md`
- `.superwork/spec/desktop/frontend/index.md`
- `.superwork/spec/desktop/backend/index.md`

**Architecture:** 共享关于页结构与品牌视觉。桌面原生管理偏好和已验签的更新包，Web 沿用服务端更新。

**Tech Stack:** React、TypeScript、Tauri、Rust

## Global Constraints

- 双端共用组件与主题，保留移动浏览器适配。
- GitHub 更新使用直连和现有签名验证。应用退出先完成终端与存储收尾。

### Task 1: 双端关于页

**Files:**

- Create: `packages/ui/src/core/settings-about.tsx`
- Modify: `apps/web/src/features/settings/components/global-settings-about.tsx`
- Modify: `desktop/src/features/settings/components/global-settings-about.tsx`
- Modify: `apps/web/src/i18n/locales/en/settings.ts`
- Modify: `apps/web/src/i18n/locales/zh-CN/settings.ts`
- Modify: `desktop/src/i18n/locales/en/settings.ts`
- Modify: `desktop/src/i18n/locales/zh-CN/settings.ts`
- Test: `apps/web/src/features/settings/components/global-settings-page.test.tsx`
- Test: `tests/e2e/app-shell-update-check.spec.ts`

**Interfaces:**

- Consumes: SettingsCard、SettingsGroup、SettingsUpdateActions、双端版本查询。
- Produces: 双端共享关于页，包含产品、更新、问题反馈与现有诊断。

**Behavior:**

- 桌面显示 GitHub 下载源，Web 显示 npm 下载源。版本检查、更新日志与诊断从设置正常进入。

**Stop Conditions:**

- 更新检查入口的位置或已有诊断操作回归时继续修复。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run apps/web/src/features/settings/components/global-settings-page.test.tsx`

Expected: 关于页结构、链接与现有状态均通过。

### Task 2: 桌面自动更新

**Files:**

- Create: `desktop/src-tauri/src/application/app_update_runtime.rs`
- Modify: `desktop/src-tauri/src/application/app_update.rs`
- Modify: `desktop/src-tauri/src/application/app_lifecycle.rs`
- Modify: `desktop/src-tauri/src/application/app_close.rs`
- Modify: `desktop/src-tauri/src/application/terminal_lifecycle.rs`
- Modify: `desktop/src-tauri/src/application/commands.rs`
- Modify: `desktop/src-tauri/src/application/mod.rs`
- Modify: `desktop/src-tauri/src/lib.rs`
- Modify: `desktop/src-tauri/build.rs`
- Modify: `desktop/src-tauri/permissions/window-command-sets.toml`
- Modify: `desktop/src/protocol/app-update.ts`
- Modify: `desktop/src/protocol/index.ts`
- Modify: `desktop/src/app/routes/index-route.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-shell-runtime.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-settings-page.tsx`
- Modify: `desktop/src/features/workbench/components/project-sidebar-actions.tsx`
- Modify: `desktop/src/platform/tauri/runtime-client.ts`
- Modify: `desktop/src/features/projects/app-update-query-options.ts`
- Modify: `desktop/src/features/settings/components/global-settings-about.tsx`

- Modify: `desktop/src/features/settings/components/global-settings-fields.tsx`
- Test: `desktop/tests/browser/app-update-settings.browser.test.tsx`
- Test: `desktop/src/features/settings/components/global-settings-about.test.ts`

**Interfaces:**

- Consumes: Tauri 已签名更新包、桌面退出清理流程、GitHub 联合版本元数据。
- Produces: 持久化更新偏好，检查时间与下载状态，以及重启或退出安装。

**Behavior:**

- 默认自动下载并在退出时安装。也可选仅提醒或手动检查。
- 自动检查与手动安装共用原生运行时，退出清理完成后才调用安装器。

**Stop Conditions:**

- 签名校验、平台安装包能力或退出清理语义有缺口时继续修复。

- [x] **Task Status:** completed

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml --lib app_update --locked`

Expected: 原有清单解析与新增更新策略验证均通过。
