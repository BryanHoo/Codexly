# Codexly UI & Interaction Redesign Implementation Plan

**Goal:** 在保持纯净极简底色与低延迟跨端契约的前提下，全面精修 Codexly（Web、移动端与桌面端）共享的 shadcn/ui AI Elements 组件与工作台交互体验。

**Suggested Spec Reads:**

- `.superwork/prd/2026-12-02-ui-interaction-redesign-design.md` — 本次全工作台界面交互精修的边界、组件职责与验收标准。
- `.superwork/spec/ui/shared/index.md` — 共享 AI Elements 底层、Trace、Diff、输入框阴影与底栏高度契约。
- `.superwork/spec/guides/theme-design.md` — 共享主题令牌与暗色 AA 对比度规则。
- `.superwork/spec/web/frontend/index.md` — Web 与移动浏览器窄屏布局和右栏透明契约。
- `.superwork/spec/desktop/frontend/index.md` — 桌面 500 行限制与 `composer-ownership` 阴影/间距约束。

**Architecture:** 将新增与精修的交互能力集中在 `packages/ui/src/agent` 与 `packages/ui/src/core`，通过纯 CSS 令牌与轻量组合组件同步驱动 Web（桌面 + 移动）和 Tauri 桌面端，保持零新依赖、零逐 Token 重渲染与 100% 既有契约兼容。

**Tech Stack:** TypeScript, React 19, Tailwind CSS v4, Radix UI / Base UI, Vitest, Playwright, pnpm workspace.

## Global Constraints

- 两端（Web / 移动端 / 桌面）共用 `packages/ui`，禁止在 `apps/web` 与 `desktop` 重复实现同一 UI 组件。
- 保留 `packages/ui/src/core/theme-tokens.css` 既有的核心浅色纯白基色与暗色对比度（4.5:1–12:1），不破坏 `app-shell-settings-defaults.spec.ts` 与 `file-theme.browser.test.tsx`。
- `[data-prompt-input]` 必须维持至少两层 alpha >= 0.1 且最大模糊 >= 6px 的零偏移投影，底部留白保持 12px，底栏高度保持 36px。
- Trace 摘要行高保持 <= 30px，保留 `agent-trace-collapse` 与 `agent-shimmer` 动画名；所有微动效遵循 `prefers-reduced-motion: reduce`，触屏交互不依赖 hover。
- 桌面端源文件与测试文件严格遵守 500 行上限（`source:lines`）。

### Task 1: Create shared AI Elements Suggestions & EmptyTimeline components

**Files:**

- Create: `packages/ui/src/agent/suggestion.tsx`
- Create: `packages/ui/src/agent/empty-timeline.tsx`
- Create: `packages/ui/src/agent/empty-timeline.test.tsx`
- Modify: `packages/ui/src/agent/agent-ui.css`
- Modify: `packages/ui/package.json`

**Interfaces:**

- Consumes: `Button` (`packages/ui/src/core/button.tsx`), `cn` (`packages/ui/src/lib/utils.ts`)
- Produces: `Suggestions`, `Suggestion`, `EmptyTimeline`, `EmptyTimelineSuggestion`, `EmptyTimelineProjectOption` exported from `@codexly/ui/agent/suggestion` and `@codexly/ui/agent/empty-timeline`

**Behavior:**

- `Suggestions` 与 `Suggestion` 对齐 shadcn/ui AI Elements 风格，提供触控友好、键盘可聚焦、自适应换行的快捷建议胶囊列表，点击时向回调传递完整提示词文本。
- `EmptyTimeline` 整合品牌图标徽章、带 `ChevronDown` 视觉提示的内联项目选择器，以及可选的快捷建议区域，支持中英文文案注入与无障碍标签。

**Stop Conditions:**

- Stop if `packages/ui/package.json` export resolution conflicts with `pnpm lint:architecture` or TypeScript path resolution.

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/ui/src/agent/empty-timeline.test.tsx`

Expected: `empty-timeline.test.tsx` passes, verifying project switching, suggestion clicks, keyboard accessibility, and empty-suggestions rendering.

### Task 2: Wire shared EmptyTimeline with localized suggestions in Web and Desktop

**Files:**

- Modify: `apps/web/src/i18n/locales/zh-CN/conversation.ts`
- Modify: `apps/web/src/i18n/locales/en/conversation.ts`
- Modify: `desktop/src/i18n/locales/zh-CN/conversation.ts`
- Modify: `desktop/src/i18n/locales/en/conversation.ts`
- Modify: `apps/web/src/features/workbench/components/task-timeline-status.tsx`
- Modify: `apps/web/src/features/workbench/components/task-timeline.tsx`
- Modify: `apps/web/src/features/workbench/components/workbench-shell-layout.tsx`
- Modify: `desktop/src/features/workbench/components/task-timeline-status.tsx`
- Modify: `desktop/src/features/workbench/components/task-timeline.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-shell-layout.tsx`
- Test: `apps/web/src/features/workbench/components/task-timeline-basics.test.tsx`

**Interfaces:**

- Consumes: `EmptyTimeline` (`@codexly/ui/agent/empty-timeline`), `WorkbenchComposerHandle.insertFollowup`
- Produces: Web 与桌面统一空态体验，按项目任务 / 临时聊天展示差异化快捷建议，点击后填入并聚焦当前输入框。

**Behavior:**

- 在 Web 与桌面端的新建任务空态中复用共享 `EmptyTimeline`，移除两端重复 JSX；点击任意建议芯片将对应提示词填入当前 `WorkbenchComposer` 并聚焦编辑器，不自动发送。

**Stop Conditions:**

- Stop if any modified desktop file approaches or exceeds the 500-line limit (`source:lines`).

- [x] **Task Status:** completed

Run: `pnpm exec vitest run apps/web/src/features/workbench/components/task-timeline-basics.test.tsx`

Expected: existing and new empty-timeline tests pass with suggestion selection wired cleanly.

### Task 3: Add MessageCopyAction micro-interaction and polish AI Elements conversation components

**Files:**

- Modify: `packages/ui/src/agent/message.tsx`
- Create: `packages/ui/src/agent/message.test.tsx`
- Modify: `packages/ui/src/agent/turn-generation-status.tsx`
- Modify: `packages/ui/src/agent/confirmation.tsx`
- Modify: `packages/ui/src/agent/conversation-sticky-prompt.tsx`
- Modify: `packages/ui/src/agent/code-block.tsx`
- Modify: `packages/ui/src/core/code-block.tsx`
- Modify: `packages/ui/src/core/bubble.tsx`
- Modify: `packages/ui/src/core/trace.tsx`
- Modify: `packages/ui/src/core/message-scroller.tsx`
- Modify: `packages/ui/src/agent/agent-ui.css`
- Modify: `packages/ui/src/agent/file-diff-card.css`
- Modify: `apps/web/src/features/workbench/components/task-timeline-status.tsx`
- Modify: `desktop/src/features/workbench/components/task-timeline-status.tsx`

**Interfaces:**

- Consumes: `Button`, `Tooltip`, `Trace`, `CodeBlock`, `Item`
- Produces: `MessageCopyAction` exported from `@codexly/ui/agent/message`, refined pill `TurnGenerationStatus`, enhanced `Confirmation` state framing, `CodeBlock` header bar, refined `Bubble`/`Trace`/`FileDiffCard`/`ConversationStickyPrompt`/`MessageScrollerButton` styles.

**Behavior:**

- `MessageCopyAction` 在复制成功后 2 秒内切换为带入场微动效的 `Check` 图标并更新 `aria-label` 与 Tooltip，失败时保持原状。
- `TurnGenerationStatus` 升级为带柔和脉冲指示点与细边框的居中胶囊条，不改变订阅频率和零逐 Token 渲染契约。
- `Confirmation` 在 `approval-requested` 态突出左侧强调条与清晰层次；`CodeBlockHeader` 增加精致顶栏分隔带；`Trace`、`FileDiffCard`、`Bubble`、`ConversationStickyPrompt` 与 `MessageScrollerButton` 增强细节质感，同时严格满足 `trace-polish` 行高和动画断言。

**Stop Conditions:**

- Stop if any change alters `agent-trace-collapse` / `agent-shimmer` animation names, pushes `trace-line` height over 30px, or changes accessible copy button names expected by tests.

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/ui/src/agent/message.test.tsx packages/ui/src/agent/acp-tool-content.test.tsx`

Expected: all shared agent component tests pass, including copy state transition, failure preservation, and timeout reset.

### Task 4: Polish PromptInput composer, attachments, and workbench shell micro-interactions

**Files:**

- Modify: `packages/ui/src/agent/prompt-input.tsx`
- Modify: `packages/ui/src/agent/prompt-input-controls.tsx`
- Modify: `packages/ui/src/agent/attachments.tsx`
- Modify: `packages/ui/src/agent/agent-ui.css`
- Modify: `packages/ui/src/core/document-workspace.css`
- Modify: `packages/ui/src/core/split-workspace.css`
- Modify: `packages/ui/src/core/workbench-inspector-rail.tsx`
- Modify: `apps/web/src/features/workbench/components/project-sidebar-task-row.tsx`
- Modify: `desktop/src/features/workbench/components/project-sidebar-task-row.tsx`
- Modify: `apps/web/src/features/workbench/components/workbench-shell-header.tsx`
- Modify: `desktop/src/features/workbench/components/workbench-shell-header.tsx`

**Interfaces:**

- Consumes: `PromptInput`, `InputGroup`, `Button`, `SplitPaneContext`
- Produces: 精细化的输入框静息/悬停/聚焦/拖拽反馈、附件卡片与提交按钮微交互、侧栏激活任务左侧指示条、顶栏重命名图标悬停渐显与文档标签平滑过渡。

**Behavior:**

- `[data-prompt-input]` 在保持双层零偏移阴影（满足 `composer-ownership.browser.test.tsx`）的基础上，增加清晰的悬停描边与拖拽高亮环；发送/停止按钮与附件移除按钮具备细腻按压反馈。
- 侧栏激活任务行在左侧呈现圆角指示条（零布局位移）；顶栏任务重命名铅笔图标在悬停/键盘聚焦时平滑显现（触屏常显）；文档工作区标签与右栏收起按钮过渡自然且保留透明背景契约。

**Stop Conditions:**

- Stop if `composer-ownership.browser.test.tsx` shadow/clearance/36px status-bar assertions fail or inspector rail background becomes opaque.

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/ui/src apps/web/src/features/workbench/components/workbench-shell-header.test.tsx apps/web/src/features/workbench/components/project-sidebar-task-list.test.tsx`

Expected: all shared UI, workbench header, and sidebar unit tests pass.

### Task 5: End-to-end verification across Web, Desktop, Architecture, and Browser suites

**Files:**

- Modify: `.superwork/plans/2026-12-02-ui-interaction-redesign.md`

**Interfaces:**

- Consumes: root and desktop verification commands from `.superwork/config.json`
- Produces: fresh verification evidence covering unit tests, typecheck, lint, architecture, build, bundle budgets, and desktop browser layout tests.

**Behavior:**

- 运行全量相关验证门槛，修复任何因本次精修引发的格式、类型、行数、测试或浏览器布局问题，并在计划中记录真实命令与结果。

**Stop Conditions:**

- Stop and report any pre-existing unrelated environment blocker clearly rather than masking it.

- [x] **Task Status:** completed

Run: `pnpm typecheck && pnpm lint && pnpm lint:architecture && pnpm format:check && pnpm exec vitest run packages/ui/src && pnpm build && pnpm bundle:check && pnpm --dir desktop check:web`

Expected: all verification gates pass cleanly without regressions.
