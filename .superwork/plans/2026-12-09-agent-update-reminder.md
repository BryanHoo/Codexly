# Feature Implementation Plan

**Goal:** 两端启动后通过通用通知提示已安装 Agent 的新版，点击后进入对应详情并启动更新。

**Suggested Spec Reads:**

- `.superwork/spec/guides/code-reuse-thinking-guide.md`
- `.superwork/spec/ui/shared/index.md`
- `.superwork/spec/web/frontend/index.md`
- `.superwork/spec/desktop/frontend/index.md`

**Architecture:** 共享启动检查和设置版本查询。提醒将 Agent 和已安装版本交给工作台设置，复用维护按钮的更新操作。

**Tech Stack:** React、TanStack Query、ACP、Vitest Browser

## Global Constraints

- Web、移动浏览器和桌面共用通知及更新实现。
- 目录读取和工作台首屏独立于版本元数据查询。维护操作遵循现有保存屏障。

### Task 1: 启动提醒和更新入口

**Files:**

- Create: `packages/ui/src/core/acp-agent-updates.tsx`
- Modify: `packages/ui/src/core/acp-engine-setup-gate.tsx`
- Modify: `packages/ui/src/core/acp-composer-settings.tsx`
- Modify: `packages/ui/src/core/acp-settings-panel.tsx`
- Modify: `packages/ui/src/core/acp-agent-maintenance.tsx`
- Modify: `apps/web/src/features/workbench/components/workbench-settings-page.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-settings-page.tsx`
- Modify: `apps/web/src/features/settings/components/global-settings-page.tsx`
- Modify: `desktop/src/features/settings/components/global-settings-page.tsx`
- Test: `desktop/tests/browser/acp-agent-updates.browser.test.tsx`

**Interfaces:**

- Consumes: 智能体目录、`checkUpdates`、Toast、工作台设置和 Agent 维护。
- Produces: 启动版本通知及定向更新请求。

**Behavior:**

- 工作台先出现。每个有可用新版的已安装 Agent 在本次启动提示一次。
- 点击后打开对应详情，只启动一次更新并显示进度。关闭提醒与检查失败时工作台保持可用。

**Stop Conditions:**

- 确认同一次启动不会反复提示，点击目标和更新引擎必须一致。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop test:browser tests/browser/acp-agent-updates.browser.test.tsx`

Expected: 双端真实设置入口在 Chromium 和 WebKit 中打开对应详情并启动更新。
