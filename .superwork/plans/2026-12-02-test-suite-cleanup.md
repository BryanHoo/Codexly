# 测试用例精简计划

**Goal:** 按测试取舍清理两端重复用例及样式实现断言，保留用户行为和共享缓存边界覆盖。

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md`，验证入口。
- `.superwork/spec/frontend-core/shared/index.md`，共享前端逻辑。
- `.superwork/spec/web/frontend/index.md` 与 `.superwork/spec/desktop/frontend/index.md`，两端验证边界。

**Architecture:** 共享缓存由一套真实 QueryClient 测试覆盖。浏览器验证用户操作、资源可加载及旧入口兼容。

**Tech Stack:** TypeScript、Vitest、Playwright。

## Global Constraints

- 删除重复用例前核对保留的入口和断言。权限、交互和状态边界继续由已有回归验证。

### Task 1: 精简已有测试

**Files:**

- Modify: `apps/web/src/app/snapshot-memory.test.ts`
- Modify: `apps/web/src/app/providers.test.tsx`
- Modify: `apps/web/src/app/brand-assets.test.ts`
- Modify: `apps/web/src/features/workbench/components/workbench-inspector-tabs.test.tsx`
- Delete: `apps/web/src/app/routes/skills-market-route.test.ts`
- Delete: `desktop/src/app/snapshot-memory.test.ts`
- Modify: `tests/e2e/app-shell-composer-input.spec.ts`
- Modify: `tests/e2e/app-shell-inspector-sidebar.spec.ts`
- Test: `tests/e2e/app-shell-skills-market.spec.ts`
- Modify: `tests/e2e/app-shell-composer-file-tree.spec.ts`

**Interfaces:**

- Consumes: `installInactiveSnapshotMemoryLimit`、真实 QueryClient、应用路由、可访问控件与交付资源。
- Produces: 聚焦业务行为的自动化回归。

**Behavior:**

- 合并两端相同缓存入口的回归。Web 旧路由保留浏览器验证，桌面保留其独立路由验证。侧栏及附件保留可见结果。

**Stop Conditions:**

- 候选删除项若保护独有的业务或已约定视觉行为，则保留该行为的验证。

- [x] **Task Status:** completed

Run: `pnpm test`

Expected: 根测试通过，另执行桌面单测、覆盖率和受影响的 Playwright 用例。

## 验证结果

- 根目录单元与集成测试及 V8 覆盖率检查均通过 3,708 项，跳过 24 项。语句、分支、函数和行覆盖率分别为 71.82%、63.97%、66.47% 和 73.96%，通过现有门禁。
- 桌面单测通过 806 项。根与桌面类型检查、Lint、架构检查、Web 与 Node 构建及变更范围格式检查通过。
- Web 受影响的 Playwright 套件在 Chromium、Firefox 与 WebKit 共通过 36 项。文件树最终版单独复跑通过 3 项。首轮两处固定颜色断言失败，最终版改为验证标签选中、菜单和文件操作。
- 根测试结果覆盖最终的单元与集成测试文件。其后仅调整 Playwright 用例，使用本次生产构建复验。全量 Web E2E 与桌面原生矩阵未运行。
- 现有规范已定义测试取舍及覆盖入口，本次仅调整验证实现。
