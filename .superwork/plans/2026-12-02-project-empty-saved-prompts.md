# 项目空态常用提示词实施计划

**Goal:** Web 与桌面的新建项目会话优先显示本项目的常用提示词。

**Suggested Spec Reads:**

- `.superwork/spec/guides/code-reuse-thinking-guide.md` — 双端复用与验证。
- `.superwork/spec/frontend-core/shared/index.md` — 常用提示词快照与范围。
- `.superwork/spec/ui/shared/index.md` — 共享界面、键盘和触控。

**Architecture:** 两端在项目空态启用共享建议区，由该区域直接订阅已有的常用提示词快照。

**Tech Stack:** React、TypeScript、Tailwind CSS、Vitest Browser。

## Global Constraints

- 共用项目空态组件与现有提示词订阅，保持低渲染占用。
- 支持窄屏 Web、触控和桌面，沿用现有提示词正文预填入口。

### Task 1: 显示项目常用提示词卡片

**Files:**

- Modify: `packages/ui/src/agent/empty-timeline.tsx`
- Modify: `apps/web/src/features/workbench/components/task-timeline-status.tsx`
- Modify: `desktop/src/features/workbench/components/task-timeline-status.tsx`
- Test: `desktop/src/features/workbench/components/task-timeline-status.browser.test.tsx`

**Interfaces:**

- Consumes: `useSavedPrompts`、已有空态建议和 `onSelectSuggestion`。
- Produces: 共享 `EmptyTimeline` 的项目建议布局及候选选择。

**Behavior:**

- 保留快照顺序，取当前项目的前四条常用提示词。默认建议按原顺序补齐。
- 卡片等宽排列，长标题单行截断。点击传递完整正文。

**Stop Conditions:**

- 项目范围或共享快照接口与预期不一致时复核计划。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop test:browser src/features/workbench/components/task-timeline-status.browser.test.tsx`

Expected: 两端入口在 Chromium 和 WebKit 通过范围过滤、顺序、补齐、截断与预填测试。

## 验证结果

- 项目空态浏览器测试 14 项通过，覆盖 Web 与桌面入口、320 像素宽视口，以及删除后的自动补位。
- 根测试通过 3745 项。Web 常用提示词端到端测试在 Chromium、Firefox 和 WebKit 通过 6 项。
- 两端静态检查和类型检查、根架构检查、Web 构建和包体预算均通过。
- 继续使用现有提示词同步快照。此处仅新增项目空态的展示规则，长期存储规范沿用现有约定。
