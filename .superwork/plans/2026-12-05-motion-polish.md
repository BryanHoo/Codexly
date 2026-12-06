# Codexly 低开销高级感动效与交互优化实现计划

**Goal:** 为 Web、移动浏览器与桌面端构建一套共享的、纯合成层低开销动效与微交互系统，全面提升浮层转场、聊天流式体验和日常高频操作的顺滑度与高级感。

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md` — 全局工程约束与验证入口
- `.superwork/spec/guides/theme-design.md` — 共享令牌入口 `packages/ui/src/core/theme-tokens.css`
- `.superwork/spec/guides/cross-platform-thinking-guide.md` — 三端复用、性能红线与包体预算
- `.superwork/spec/ui/shared/index.md` — 共享 AI Elements、Trace、Dialog/Drawer、Popover 与设置交互契约
- `.superwork/spec/web/frontend/index.md` — Web / 移动浏览器性能与布局验证要求
- `.superwork/spec/desktop/frontend/index.md` — 桌面 500 行文件限制、Modern 构建与浏览器验证要求
- `.superwork/prd/2026-12-05-motion-polish-design.md` — 本次动效与交互优化设计文档

**Architecture:** 在 `packages/ui/src/core/theme-tokens.css` 统一维护动效时长与物理缓动令牌，新增共享样式 `packages/ui/src/core/motion.css` 覆盖全系 Radix 浮层与基础微交互关键帧，并由 `apps/web/src/shared/styles/globals.css` 与 `desktop/src/shared/styles/globals.css` 统一导入；同步升级 Base UI 浮层、流式正文/代码行、会话时间线与工作台交互细节，零新增第三方依赖。

**Tech Stack:** TypeScript, React 19, Tailwind CSS v4, CSS Animations/Transitions, Base UI, Radix UI, Vitest Browser Mode (Chromium/WebKit), Playwright

## Global Constraints

- 禁止引入新第三方动画库；严守 Web 首屏 gzip 360 KiB / 工作台就绪 520 KiB 与桌面 475 KB 预算。
- 所有持续性及入场动效必须优先使用 GPU 合成层属性（`transform`/`opacity`），禁止在流式 token 更新路径中引入逐帧 React 状态或全屏 `backdrop-filter`。
- 严格保留既有测试契约：`[data-streaming-text-reveal]` 保留 `agent-text-reveal` 且首帧 `opacity > 0`；`AgentEntry` 保留 `id: "agent-entry"`、`delay: 0`、首帧 `opacity > 0`；`.agent-trace-content[data-state="closed"]` 保留 `agent-trace-collapse`；`Skeleton` 保留 `pulse`；`prefers-reduced-motion: reduce` 禁用所有动画和过渡；桌面 `html[data-detail-view-suspended]` 暂停动画。
- 所有代码与测试须遵循桌面 500 行文件限制，并在关键逻辑处添加清晰中文注释。

### Task 1: 建立共享动效令牌与全系浮层转场

**Files:**

- Modify: `packages/ui/src/core/theme-tokens.css`
- Create: `packages/ui/src/core/motion.css`
- Modify: `packages/ui/package.json`
- Modify: `apps/web/src/shared/styles/globals.css`
- Modify: `desktop/src/shared/styles/globals.css`
- Modify: `packages/ui/src/core/modal-surface-styles.tsx`
- Modify: `packages/ui/src/core/dialog-surface.tsx`
- Modify: `packages/ui/src/core/drawer-surface.tsx`
- Modify: `packages/ui/src/core/dropdown-menu.tsx`
- Modify: `packages/ui/src/core/context-menu.tsx`
- Modify: `packages/ui/src/core/hover-card.tsx`
- Modify: `packages/ui/src/core/select.tsx`
- Modify: `packages/ui/src/core/settings-dropdown.tsx`
- Modify: `packages/ui/src/core/tooltip.tsx`
- Test: `desktop/tests/browser/motion-polish.browser.test.tsx`

**Interfaces:**

- Consumes: `ThemeTokensCss`
- Produces: `SharedMotionTokensAndSurfaces`

**Behavior:**

- 两端共享 `theme-tokens.css` 定义统一动效时长与曲线令牌，移除 Web/桌面 `globals.css` 重复定义，并统一导入 `@codexly/ui/core/motion.css`。
- 所有 Radix 浮层（Popover、DropdownMenu、ContextMenu、HoverCard、Select）以触发锚点为变换原点，按 `data-side` 执行轻柔缩放位移入场与利落退场；Base UI Dialog/Drawer/SettingsDropdown/Tooltip 升级为统一的物理减速入退场曲线并保留 `data-swiping:transition-none`。
- 开启 `prefers-reduced-motion: reduce` 时，所有浮层动画与过渡立即禁用。

**Stop Conditions:**

- 若任意既有浮层测试（Tooltip、Dialog 关闭、Dropdown/Select）因退出时长或焦点恢复失败，必须先调整时长或选择器后再继续。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop exec vitest run --config vitest.browser.config.ts tests/browser/motion-polish.browser.test.tsx src/shared/components/core/dialog-close.browser.test.tsx`

Expected: 浮层动效、减弱动态效果及弹窗关闭浏览器测试全部通过。

### Task 2: 优化聊天流式输出与会话时间线质感

**Files:**

- Modify: `packages/ui/src/agent/streaming-markdown.tsx`
- Modify: `packages/ui/src/agent/streaming-markdown.css`
- Modify: `packages/ui/src/agent/motion.tsx`
- Modify: `packages/ui/src/agent/agent-ui.css`
- Modify: `packages/ui/src/agent/file-diff-card.css`
- Modify: `packages/ui/src/agent/turn-generation-status.tsx`
- Modify: `packages/ui/src/agent/running-reply-status.tsx`
- Modify: `packages/ui/src/agent/conversation-sticky-prompt.tsx`
- Modify: `packages/ui/src/agent/empty-timeline.tsx`
- Modify: `packages/ui/src/core/trace.tsx`
- Modify: `packages/ui/src/core/message-scroller.tsx`
- Test: `desktop/tests/browser/motion-polish.browser.test.tsx`
- Test: `desktop/src/shared/components/agent/streaming-polish.browser.test.tsx`

**Interfaces:**

- Consumes: `SharedMotionTokensAndSurfaces`
- Produces: `StreamingAndTimelineMotion`

**Behavior:**

- 流式正文增量保留 `agent-text-reveal` 且首帧 `opacity > 0`，使用指数减速曲线柔化显现；流式代码块仅在 `mode !== "static" && isAnimating` 时为新行播放一次性淡入，静态历史零动画。
- `TurnGenerationStatus` 挂载轻柔上滑淡入且引擎图标呈克制呼吸态；`RunningReplyStatus` 增加柔和运行指示点；`ConversationStickyPrompt` 出现时轻柔下滑浮现；`EmptyTimeline` 呈极短层级淡入；`FileDiffCard` 运行态圆点带克制呼吸。
- 所有动画在 `prefers-reduced-motion: reduce` 下归零，且不破坏 `streaming-polish`、`trace-entry`、`trace-polish` 的所有既有断言。

**Stop Conditions:**

- 若流式文本追加触发已完成 Markdown 块重渲染，或静态历史正文/代码行触发任何入场动画，立即停止并修正。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop exec vitest run --config vitest.browser.config.ts tests/browser/motion-polish.browser.test.tsx src/shared/components/agent/streaming-polish.browser.test.tsx src/shared/components/agent/trace-entry.browser.test.tsx src/shared/components/agent/trace-polish.browser.test.tsx`

Expected: 全部流式动效与 Trace 浏览器测试在 Chromium/WebKit 通过。

### Task 3: 升级高频控件触感与双端工作台微交互

**Files:**

- Modify: `packages/ui/src/core/button.tsx`
- Modify: `packages/ui/src/core/switch.tsx`
- Modify: `packages/ui/src/core/checkbox.tsx`
- Modify: `packages/ui/src/agent/prompt-input.tsx`
- Modify: `packages/ui/src/agent/prompt-input-controls.tsx`
- Modify: `packages/ui/src/core/settings.css`
- Modify: `packages/ui/src/core/sidebar.css`
- Modify: `packages/ui/src/core/document-workspace.css`
- Modify: `apps/web/src/shared/styles/workbench.css`
- Modify: `desktop/src/shared/styles/workbench.css`
- Test: `desktop/tests/browser/motion-polish.browser.test.tsx`

**Interfaces:**

- Consumes: `SharedMotionTokensAndSurfaces`
- Produces: `TactileControlsAndWorkbenchMotion`

**Behavior:**

- 非内嵌/非链接 `Button` 增加克制的 `:active` 轻按缩放反馈；`Switch` 滑块使用弹簧曲线并带按压微延展；`Checkbox` 勾选图标使用微弹入场。
- 输入框聚焦、拖放高亮、附件芯片、斜杠命令菜单和附件菜单具备一致顺滑的入场与状态过渡。
- Web 与桌面共享一致的工作台侧栏/右栏展开曲线、移动遮罩淡入、任务行操作按钮淡入、分栏拖柄高亮、设置左侧激活指示条入场及文档标签切换过渡，且 `prefers-reduced-motion: reduce` 完整生效。

**Stop Conditions:**

- 若任何按钮几何位置、弹窗关闭对齐、输入框阴影或桌面 500 行检查出现回归，立即停止并修正。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop exec vitest run --config vitest.browser.config.ts tests/browser/motion-polish.browser.test.tsx src/shared/components/core/loading-skeleton.browser.test.tsx`

Expected: 高频控件微交互、工作台样式及骨架屏回归全部通过。

### Task 4: 执行全量跨端构建、包体预算与性能验证

**Files:**

- Test: `desktop/tests/browser/motion-polish.browser.test.tsx`
- Test: `tests/e2e/app-shell-trace-motion.spec.ts`
- Test: `tests/e2e/app-shell-tooltip.spec.ts`
- Test: `tests/e2e/app-shell-toast.spec.ts`
- Test: `tests/e2e/app-shell-skeleton.spec.ts`

**Interfaces:**

- Consumes: `SharedMotionTokensAndSurfaces`
- Consumes: `StreamingAndTimelineMotion`
- Consumes: `TactileControlsAndWorkbenchMotion`
- Produces: `VerifiedCrossPlatformMotionRelease`

**Behavior:**

- 验证根仓库静态检查、架构检查、单元测试、性能测试、生产构建与 Web 包体预算无回归。
- 验证桌面端 `check:web`（含 500 行检查、Modern 构建与包体预算）及关键 E2E/浏览器回归用例全部通过。

**Stop Conditions:**

- 若任意类型、Lint、架构、包体预算或测试命令失败，必须定位修复并重新验证，不得跳过。

- [x] **Task Status:** completed

Run: `pnpm typecheck && pnpm lint && pnpm lint:architecture && pnpm test && pnpm test:performance && pnpm build && pnpm bundle:check && pnpm --dir desktop check:web`

Expected: 全部检查与构建命令退出码为 0，两端包体均处于预算范围内。

## Final Verification Ledger

- **Simplification Outcome:** `changed` — 移除两端已零使用的 `@import "tw-animate-css"`，将 Base UI 浮层（Dialog/Drawer）与高频控件过渡收敛至共享 `packages/ui/src/core/motion.css`，并将 `SettingsDropdown` 弹层动效下沉至按需加载的 `packages/ui/src/core/settings.css`（同时由 `settings-dropdown.tsx` 自导入），使桌面首屏加载体积控制在 `474,852 / 475,000 bytes`，Web 首屏控制在 `356.64 / 360.00 KiB`；简化后已完成全量重新验证。
- **Spec Decision:** `no-update` — `update_spec.py` 返回 `no-update`，本次优化遵守既有三端共享令牌与包体预算规范，未引入需更新 durable spec 的协议或边界变更。
- **Fresh Verification Results:**
  - `pnpm typecheck && rtk bypass pnpm lint && pnpm lint:architecture && pnpm build && pnpm bundle:check && pnpm --dir desktop check:web`: Exit 0（Web 首屏 gzip `356.64 / 360.00 KiB`、工作台就绪 `509.65 / 520.00 KiB`；桌面 500 行检查、oxlint、tsc、172 个单测、Modern 构建与 `474,852 / 475,000 bytes` 预算全部通过）
  - `pnpm --dir desktop exec vitest run --config vitest.browser.config.ts tests/browser/motion-polish.browser.test.tsx src/shared/components/core/dialog-close.browser.test.tsx src/shared/components/core/loading-skeleton.browser.test.tsx src/shared/components/agent/streaming-polish.browser.test.tsx src/shared/components/agent/trace-entry.browser.test.tsx src/shared/components/agent/trace-polish.browser.test.tsx`: Exit 0（Chromium + WebKit 共 12 test files / 66 tests 全部通过）
  - `pnpm exec playwright test tests/e2e/app-shell-trace-motion.spec.ts tests/e2e/app-shell-tooltip.spec.ts tests/e2e/app-shell-toast.spec.ts tests/e2e/app-shell-skeleton.spec.ts`: Exit 0（`PASS 34, FAIL 0`）
  - `pnpm test:performance`: Exit 0（6 test files, 14 passed, 1 skipped）
  - `pnpm test` + `LC_ALL=C pnpm exec vitest run packages/server/src/git-commit.test.ts packages/server/src/git-history-unpushed.test.ts`: 全部 684 个测试文件覆盖通过（本机中文 locale 下 2 个断言英文 git 文案的后端测试在 `LC_ALL=C` 下 `PASS 22, FAIL 0`）
