# 操作反馈统一通知实施计划

**Goal:** 将共享 UI、Web 与桌面上的操作结果迁入全局 Toast。

**Suggested Spec Reads:**

- `.superwork/spec/guides/code-reuse-thinking-guide.md` 的共享 Toast 与 Dialog 约定。
- `.superwork/spec/guides/cross-platform-thinking-guide.md` 的窄屏与性能边界。

**Architecture:** 用户操作在请求结算时通知。查询和受控错误在状态变化时通知。保留校验、重试、草稿以及长期业务状态。

**Tech Stack:** React、Base UI Toast、Vitest、pnpm。

## Global Constraints

- Web、移动浏览器和桌面复用现有 Toast manager，维持单个宿主容器。
- 核对键盘焦点、弹窗交互、语言以及请求重试。

### Task 1: 迁移操作结果并验证双端

**Files:**

- Modify: `.superwork/spec/guides/code-reuse-thinking-guide.md`
- Modify: `apps/web/src/features/pets/components/global-settings-pets.test.tsx`
- Modify: `apps/web/src/features/pets/components/global-settings-pets.tsx`
- Modify: `apps/web/src/features/projects/app-update-query-options.ts`
- Modify: `apps/web/src/features/settings/components/custom-background-gallery.tsx`
- Modify: `apps/web/src/features/settings/components/global-settings-about.tsx`
- Modify: `apps/web/src/features/settings/components/global-settings-page.test.tsx`
- Modify: `apps/web/src/features/workbench/components/commit-changes-controller.tsx`
- Modify: `apps/web/src/features/workbench/components/commit-changes-panel.test.tsx`
- Modify: `apps/web/src/features/workbench/components/git-remote-status.test.tsx`
- Modify: `apps/web/src/features/workbench/components/use-project-file-mutations.tsx`
- Modify: `apps/web/src/features/workbench/components/workbench-inspector-goal.tsx`
- Modify: `desktop/src/features/pets/components/global-settings-pets.tsx`
- Modify: `desktop/src/features/projects/app-update-query-options.ts`
- Modify: `desktop/src/features/settings/components/custom-background-gallery.tsx`
- Modify: `desktop/src/features/settings/components/global-settings-about.tsx`
- Modify: `desktop/src/features/terminal/components/terminal-panel.tsx`
- Modify: `desktop/src/features/workbench/components/async-questions.tsx`
- Modify: `desktop/src/features/workbench/components/commit-changes-controller.tsx`
- Modify: `desktop/src/features/workbench/components/project-file-creation.browser.test.tsx`
- Modify: `desktop/src/features/workbench/components/project-sidebar-actions.browser.test.tsx`
- Modify: `desktop/src/features/workbench/components/use-project-file-mutations.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-composer-view.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-inspector-goal.tsx`
- Modify: `desktop/src/shared/components/core/project-file-mutation.browser.test.tsx`
- Modify: `desktop/tests/browser/acp-auth-settings.browser.test.tsx`
- Modify: `desktop/tests/browser/acp-plan-history.browser.test.tsx`
- Modify: `desktop/tests/browser/acp-plan-workspace.browser.test.tsx`
- Modify: `desktop/tests/browser/git-discard.browser.test.tsx`
- Modify: `packages/ui/src/core/acp-agent-maintenance.tsx`
- Modify: `packages/ui/src/core/acp-auth-elicitation.tsx`
- Modify: `packages/ui/src/core/acp-catalog-settings.tsx`
- Modify: `packages/ui/src/core/acp-connection-form.tsx`
- Modify: `packages/ui/src/core/acp-plan-editor.tsx`
- Modify: `packages/ui/src/core/acp-plan-history.tsx`
- Modify: `packages/ui/src/core/acp-plan-workspace.tsx`
- Modify: `packages/ui/src/core/acp-provider-settings.tsx`
- Modify: `packages/ui/src/core/acp-scheduled-config-dialog.tsx`
- Modify: `packages/ui/src/core/acp-scheduled-task.tsx`
- Modify: `packages/ui/src/core/app-update-dialog.tsx`
- Modify: `packages/ui/src/core/git-discard-dialog.tsx`
- Modify: `packages/ui/src/core/git-remote-config-dialog.tsx`
- Modify: `packages/ui/src/core/git-remote-dialog.tsx`
- Modify: `packages/ui/src/core/git-remote-status.tsx`
- Modify: `packages/ui/src/core/new-project-dialog.tsx`
- Modify: `packages/ui/src/core/personalization-instructions-editor.tsx`
- Modify: `packages/ui/src/core/project-file-creation-labels.tsx`
- Modify: `packages/ui/src/core/project-file-creation.tsx`
- Modify: `packages/ui/src/core/project-file-mutation.tsx`
- Modify: `packages/ui/src/core/saved-prompt-editor.tsx`
- Modify: `packages/ui/src/core/saved-prompts-settings.tsx`
- Modify: `packages/ui/src/core/text-editor-conflict.tsx`
- Modify: `tests/e2e/app-shell-commit-mutation.spec.ts`
- Modify: `tests/e2e/app-shell-new-project.spec.ts`
- Modify: `tests/e2e/app-shell-settings-connection.spec.ts`
- Create: `packages/ui/src/core/use-error-notification.tsx`

**Interfaces:**

- Consumes: `toast.error`、`toast.success`、各端现有错误与重试回调。
- Produces: 全局操作结果及保留原提交入口的表单。

**Behavior:**

- 服务端拒绝文件创建时 Toast 提示冲突，表单保留名称并允许重试。
- 其他操作即时反馈沿用全局宿主，已有持久状态和可操作恢复入口继续可用。

**Stop Conditions:**

- 受并行改动影响且无法确认归属时，保留相关文件并记录。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop test:browser project-file-creation project-file-mutation git-discard project-sidebar-actions acp-plan-workspace acp-plan-history --maxWorkers=2 --reporter=dot`

Expected: 文件和 Git 失败 Toast 可见，修正或重试后继续原流程。

## 验证结果

- 桌面 Chromium 和 WebKit 定向回归 62 项通过，ACP 登录与配置独立回归 44 项通过。
- Web 端到端 24 项通过，覆盖 Chromium、Firefox、WebKit 和移动宽度。
- 桌面单元测试 824 项通过。根测试 3711 项通过、24 项跳过。两项服务端重启测试在并行运行时超时，对应两份测试文件以单 worker 重跑，23 项全部通过。
- Web 与桌面生产构建、包体预算、类型检查、根 lint 和依赖边界检查通过。性能测试 14 项通过、1 项跳过。
- 文件创建冲突保留输入并可重试，Git 部分推送失败保留详情入口，新建项目注册失败只显示一条通知并复用已创建的目录。
