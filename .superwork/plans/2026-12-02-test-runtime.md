# 测试耗时优化

**Goal:** 缩短根测试、Web 端到端与桌面浏览器的可避免耗时。

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md`，测试命令与验证范围。
- `.superwork/spec/desktop/frontend/index.md`，桌面前端回归入口。
- `.superwork/spec/ui/shared/index.md`，Trace 与可访问性要求。

**Architecture:** 等待实际就绪信号，移除只用于展示的录屏和截图。

**Tech Stack:** Vitest、Playwright、TypeScript。

## Global Constraints

- 保留真实交互、失败路径与跨浏览器覆盖。

### Task 1: 精简 Web 与桌面浏览器的等待和媒体产物

**Files:**

- Modify: `tests/e2e/app-shell-trace-motion.spec.ts`
- Modify: `desktop/src/features/search/history-location.browser.test.tsx`
- Modify: `desktop/src/features/settings/components/global-settings-page.browser.test.tsx`
- Modify: `desktop/src/features/settings/components/workbench-background-settings.browser.test.tsx`

**Interfaces:**

- Consumes: 浏览器 Trace、设置和历史定位现有测试。
- Produces: 可直接比较前后耗时的行为回归。

**Behavior:**

- 等待可观察状态，覆盖正常与减少动效、宽窄布局、权限及历史定位。移除成功运行中用于展示的媒体产物。

**Stop Conditions:**

- 媒体产物参与断言或用于明确验收时保留。

- [x] **Task Status:** completed

Run: `pnpm exec playwright test tests/e2e/app-shell-trace-motion.spec.ts --workers=2`

Expected: 12 项跨浏览器 Trace 用例通过，桌面相关 Chromium 与 WebKit 用例继续通过。

### Task 2: 复用任务导航的 HTTP 测试服务

**Files:**

- Modify: `packages/server/src/app-task-navigation.test.ts`

**Interfaces:**

- Consumes: `GET /v1/projects/:projectId/tasks/:taskId/navigation`。
- Produces: 同一服务实例上的独立导航用例。

**Behavior:**

- 复用无写入的 Fastify 实例，保留未归档、归档、状态未知、缺失及历史不可用五种响应和归档查询约束。

**Stop Conditions:**

- 用例之间若共用可变业务状态，恢复独立实例。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/server/src/app-task-navigation.test.ts`

Expected: 五个导航用例全部通过，服务启动次数由五次减至一次。

## 验证结果

- Trace 以相同产物、双 worker 与三种浏览器执行，12 项通过。独立运行的整组耗时从 35.2 秒降到 21.4 秒。
- 任务导航专项单独执行，5 项通过。Vitest JSON 报告从启动到最后一个用例完成用时从 6.6 秒降到 2.6 秒。每轮 Fastify 启动由 5 次降为 1 次。
- 桌面 Chromium 和 WebKit 的 3 个相关测试文件共通过 42 项。Vitest JSON 报告用时从 14.1 秒降到 7.5 秒，两轮后台负载不同。历史定位移除了每个浏览器 1.2 秒的固定等待。
- 全量根测试前后均通过 3,708 项，跳过 24 项。全量复跑启动后调整了导航夹具的清理钩子，最终文件随后单独复跑通过。两端类型检查、Lint、根目录变更文件的 Prettier 检查和 Git 差异检查均通过。
- Ubuntu CI 目前在普通测试完成后再以覆盖率模式运行同一批用例。相关入口与 Superwork 公告板上的发布任务重叠，本次集中在独立测试文件。
- 全量 Web E2E、全量桌面浏览器与桌面原生矩阵未在本次运行。
