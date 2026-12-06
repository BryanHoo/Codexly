# Codexly 低开销高级感动效与交互优化设计

## Goal

在不增加第三方动画依赖、不增加逐 token React 渲染开销、不破坏三端包体预算和渲染性能基线的前提下，为 Codexly（Web、移动浏览器、macOS/Windows/Ubuntu 桌面端）建立一套克制、流畅、具备一线桌面/AI 产品质感（参考 Linear、Apple HIG、Claude、ChatGPT、Cursor、Raycast）的共享动效与微交互体系，重点覆盖高频常用操作、浮层转场和聊天流式体验。

## Suggested Spec Reads

- `.superwork/spec/guides/index.md`
- `.superwork/spec/guides/theme-design.md`
- `.superwork/spec/guides/cross-platform-thinking-guide.md`
- `.superwork/spec/ui/shared/index.md`
- `.superwork/spec/web/frontend/index.md`
- `.superwork/spec/desktop/frontend/index.md`

## Existing Context

- 两端（`apps/web` 与 `desktop`）在 `globals.css` 中共享导入 `packages/ui/src/core/theme-tokens.css`、`agent-ui.css`、`streaming-markdown.css`、`document-workspace.css`、`toaster.css`、`focus.css`，并复用 `@codexly/ui` 组件。
- 现有动效基础良好但存在明显断层：
  1. **令牌分散**：`--ui-motion-fast/normal` 与 `--ui-ease-standard` 在 Web/桌面 `globals.css` 各自重复定义，组件内大量硬编码 `140ms`/`160ms`/`ease`/`ease-out`。
  2. **浮层生硬闪现**：`DropdownMenuContent`、`ContextMenuContent`、`ContextMenuSubContent`、`HoverCardContent`、Base UI `SettingsDropdown` (`Select.Popup`)、全部 Radix `Popover.Content`（模型选择器、分支切换、Git 菜单、分屏菜单、底栏帮助菜单等）、斜杠命令菜单 `PromptInputCommand` 和附件菜单均缺少入场/退场过渡，点击时直接跳出。
  3. **高频交互反馈偏平**：通用 `Button` 仅做 `brightness-90` 缺乏轻按弹性反馈；`Switch` 滑块缺少弹簧手感；`Checkbox` 对勾缺少轻弹确认；任务行 `.task-actions` 悬停无淡入直接闪现；移动端侧栏/右栏遮罩无淡入过渡；设置导航和 ACP Agent 激活指示条无入场动效。
  4. **聊天流式体验可进一步丝滑化**：`agent-text-reveal` 使用普通 `ease-out 180ms`；流式代码块新行 `[data-streaming-code-line]` 无柔入；生成状态行 `TurnGenerationStatus` 出现与等待图标缺乏呼吸生命感；顶部吸顶用户问题胶囊 `ConversationStickyPrompt` 出现时生硬闪现；新建聊天欢迎页 `EmptyTimeline` 缺少轻巧的层级入场；行内文件差异卡片运行态圆点静止。
- 性能与兼容红线：
  - Web 首屏 gzip 预算 360 KiB、工作台就绪 520 KiB；桌面初始加载 475 KB。
  - 既有测试强契约：`[data-streaming-text-reveal]` 须保留 `animation-name: agent-text-reveal` 且首帧 `opacity > 0`；`AgentEntry` 须保留 `id: "agent-entry"`、`delay: 0`、首帧 `opacity > 0`；`.agent-trace-content[data-state="closed"]` 须保留 `agent-trace-collapse`；Running trace title 须保留 `agent-shimmer`；`Skeleton` 须保留 `pulse`；`prefers-reduced-motion: reduce` 下所有动效立即归零或禁用；桌面 `html[data-detail-view-suspended]` 下所有 CSS 动画自动暂停。

## Approaches Considered

| 方案                                                        | 说明                                                                                                                                                  | 性能与包体                                                     | 覆盖度                               | 结论     |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------ | -------- |
| A. 引入 Framer Motion / Motion                              | JS 弹簧物理引擎驱动组件布局动画                                                                                                                       | 新增 ~35–50 KiB gzip，触碰首屏/工作台预算，增加 React 调度开销 | 高                                   | 不采用   |
| B. 纯 CSS 共享动效令牌 + 合成层关键帧 + 少量原生 WAAPI 精调 | 在 `packages/ui/src/core/` 定义统一动效令牌与 `motion.css`，所有浮层/微交互/流式柔入全部在浏览器合成层（`transform`/`opacity`）执行，0 新增第三方依赖 | ~1–1.5 KiB gzip CSS，0 JS 运行时增长，60–120fps 合成线程执行   | 覆盖 Web/移动/桌面三端               | **推荐** |
| C. 仅微调聊天组件                                           | 只改 `streaming-markdown.css` 和 `agent-ui.css`                                                                                                       | 极小                                                           | 遗漏全部菜单、弹窗、开关、侧栏与设置 | 不足     |

## Recommended Architecture & Motion Language

采用 **方案 B：Precision Studio Craft（克制、迅捷、物理减速、零布局抖动）**。

### 1. 统一动效令牌（`packages/ui/src/core/theme-tokens.css`）

将动效时长与缓动曲线收口到两端共享的 `theme-tokens.css`：

- `--ui-motion-instant: 90ms`（Tooltip、微状态切换）
- `--ui-motion-fast: 140ms`（按钮、菜单项、悬停操作、退场动画）
- `--ui-motion-normal: 200ms`（浮层入场、侧栏抽屉、消息柔入、设置切换）
- `--ui-motion-slow: 260ms`（大抽屉、欢迎页层级展开）
- `--ui-ease-standard: cubic-bezier(0.2, 0, 0, 1)`（常规状态切换）
- `--ui-ease-out: cubic-bezier(0.22, 1, 0.36, 1)`（指数减速入场/滑入，Linear/Apple 风格）
- `--ui-ease-in: cubic-bezier(0.4, 0, 1, 1)`（利落退场，不拖泥带水）
- `--ui-ease-spring: cubic-bezier(0.34, 1.32, 0.64, 1)`（仅用于 14–20px 极小微交互：Switch 滑块、Checkbox 勾号、复制/发送图标切换）

### 2. 共享动效样式表（`packages/ui/src/core/motion.css`，导出为 `@codexly/ui/core/motion.css`）

由 `apps/web/src/shared/styles/globals.css` 与 `desktop/src/shared/styles/globals.css` 统一导入，提供：

- **Radix 全系浮层方向感知入退场**：统一匹配 `[data-radix-popper-content-wrapper] > [data-state][data-side]` 以及 `[data-slot="select-content"]`、`[data-slot="dropdown-menu-content"]`、`[data-slot="context-menu-content"]`、`[data-slot="hover-card-content"]`，以触发点为 `transform-origin`，按 `data-side`（top/bottom/left/right）执行 `3px` 轻量位移 + `scale(0.97)` + `opacity` 的 `150ms var(--ui-ease-out)` 入场与 `110ms var(--ui-ease-in)` 退场。一次覆盖模型选择器、Git/分支浮层、分屏菜单、帮助菜单、右键菜单、下拉菜单、来源预览与上下文 HoverCard。
- **Base UI 浮层升级**：
  - `DialogSurface` / `DialogOverlay`：入场 `200ms var(--ui-ease-out)`（`scale(0.97) translateY(4px)` -> 原位），退场 `130ms var(--ui-ease-in)`，遮罩纯 `opacity` 过渡（不使用全屏 `backdrop-filter` 避免低端 GPU 掉帧）。
  - `DrawerSurface` / `DrawerOverlay`：使用 `240ms var(--ui-ease-out)`，`data-swiping:transition-none` 保留 1:1 跟手拖拽。
  - `SettingsDropdown`（Base UI `Select.Popup`）：补充 `origin-(--transform-origin)` + `data-starting-style` / `data-ending-style` 轻量缩放淡入淡出。
  - `TooltipContent`：保持极速 `110ms var(--ui-ease-out)`，在 `prefers-reduced-motion: reduce` 下严格 `transition: none`。
- **高频微交互动效原语**：
  - `Button`：新增克制的按压微缩放 `active:scale-[0.975]`（排除 `embedded` 与 `link` 变体，且在 `motion-reduce` 下归零），统一平滑颜色/边框/阴影过渡。
  - `Switch`：滑块采用 `var(--ui-ease-spring)` 弹性过渡，按压态轻微横向延展（`group-active/switch:w-[1.125rem]`）。
  - `Checkbox`：对勾/半选图标出现时执行 `160ms var(--ui-ease-spring)` 微弹入场。
  - `PromptInputCommand` / 附件菜单：向上的轻量弹出动效（`translateY(4px) scale(0.985)` -> 原位，`140ms var(--ui-ease-out)`）。
  - 附件芯片 `[data-slot="attachment"]`：新增轻巧缩放淡入入场。
  - 侧栏任务操作 `.task-actions`：补齐平滑 `opacity` 淡入；移动侧栏/右栏遮罩补齐 `opacity` 淡入；桌面侧栏/右栏展开使用 `220ms var(--ui-ease-out)`；分栏拖柄悬停/激活宽度与色带更清晰。
  - 设置页 `.settings-nav-item[aria-current="page"]::before` 与 `.settings-agent-row[data-active="true"]::before` 左侧指示条增加 `scaleY` 顺滑伸展入场。
  - 文档标签页 `.document-workspace-tab` 统一缓动与拖放插入线 `scaleY` 提示。

### 3. 聊天流式与时间线质感（`packages/ui/src/agent/*`）

- **流式正文柔入**（`streaming-markdown.css`）：将 `agent-text-reveal` 优化为 `220ms var(--ui-ease-out)` 从 `opacity: 0.25` 柔滑浮现至 `1`，保留 `animation-name: agent-text-reveal` 与首帧可见契约，0 排版抖动。
- **流式代码行柔入**（`streaming-markdown.tsx` + `streaming-markdown.css`）：仅在 `AnimationContext` 为 `true`（实时流式且非 `static` 历史）时，为 `StreamingCode` 标记 `data-streaming-animating="true"`，让每条新到达的代码行 `[data-streaming-code-line]` 在首次挂载时以纯合成层 `opacity: 0.28 -> 1`（`200ms var(--ui-ease-out)`）丝滑显现；复用 `key={index}` 确保同行后续追加不重播。
- **新消息与步骤入场**（`packages/ui/src/agent/motion.tsx`）：保持 `id: "agent-entry"`、`delay: 0`、首帧 `opacity > 0`、历史与后台不补播，微调曲线至 `cubic-bezier(0.22, 1, 0.36, 1)`，消息块使用 `220ms`（`translateY(7px) scale(0.994)` -> 原位），Trace 步骤使用 `180ms`（`translateY(5px)` -> 原位）。
- **生成状态行与等待呼吸**（`turn-generation-status.tsx`、`running-reply-status.tsx`、`agent-ui.css`）：
  - `TurnGenerationStatus` 入场采用轻柔上滑淡入（`180ms var(--ui-ease-out)`）。
  - 生成中 `AgentEngineIcon` 叠加极克制的呼吸脉冲（纯 `transform`/`opacity`），并在 `prefers-reduced-motion: reduce` 与后台挂起态自动停止。
  - `RunningReplyStatus` 左侧增加柔和呼吸光点指示，增强等待首 token 时的生命感与确定性。
- **吸顶问题胶囊**（`conversation-sticky-prompt.tsx`、`agent-ui.css`）：出现时从顶部轻柔下滑淡入（`180ms var(--ui-ease-out)`，`translateY(-6px) -> 0`），悬停时箭头微微上扬。
- **复制与发送图标切换**（`agent-ui.css`）：`.agent-submit-icon` 升级为 `200ms var(--ui-ease-spring)` 轻弹显隐。
- **行内文件差异卡片**（`file-diff-card.css`）：运行中状态圆点叠加克制呼吸光晕，展开/收起箭头采用 `var(--ui-ease-out)`。
- **新建会话欢迎页**（`empty-timeline.tsx`、`agent-ui.css`）：图标、标题、建议胶囊采用极短节奏（0ms / 40ms / 75ms，总计 < 280ms）的上浮淡入，纯 CSS 且不阻塞交互。

## Error Handling & Safety Boundaries

- **减弱动态效果（`prefers-reduced-motion: reduce`）**：`motion.css`、`agent-ui.css`、`streaming-markdown.css`、`file-diff-card.css`、`settings.css` 及两端 `workbench.css` 均显式覆盖，确保系统开启减弱动效时全部动画/过渡立即关闭（`animation: none` / `transition: none` / `transform: none`）。
- **后台节能与防重播**：所有新增持续性 CSS 动画（引擎呼吸、运行圆点）均自动受桌面 `html[data-detail-view-suspended]` 暂停规则控制；`AgentEntry` 沿用 `visibilitychange` 取消机制；流式代码行仅在 `mode !== "static" && isAnimating` 时激活，历史消息零动画。
- **布局与焦点安全**：不改变任何按钮几何尺寸、弹窗关闭按钮位置、更新按钮坐标或滚动容器测量；不增加全屏 `backdrop-filter`；不引入逐帧 JS `requestAnimationFrame` 轮询或 React 状态更新。
- **桌面源文件行数约束**：仅修改既有小型共享模块或新增独立小文件，严守 500 行限制。

## Verification Strategy

1. **新增跨端浏览器回归测试** `desktop/tests/browser/motion-polish.browser.test.tsx`（在真实样式下覆盖 Chromium / WebKit 与正常/减弱动态效果）：
   - 验证共享动效令牌生效；
   - 验证 Radix 浮层（DropdownMenu / ContextMenu / HoverCard）、Base UI 浮层（Dialog / SettingsDropdown）、`Switch`、`Checkbox`、`Button` 在正常模式下具备预期动画/过渡，在 `prefers-reduced-motion: reduce` 下归零；
   - 验证流式代码行仅在 `mode="streaming" isAnimating` 时启用淡入，在 `mode="static"` 历史模式下不触发动画；
   - 验证 `TurnGenerationStatus`、`ConversationStickyPrompt`、`EmptyTimeline` 动效与减弱动态效果边界。
2. **既有动效/流式/浮层/布局回归**：
   - `desktop/src/shared/components/agent/streaming-polish.browser.test.tsx`
   - `desktop/src/shared/components/agent/trace-entry.browser.test.tsx`
   - `desktop/src/shared/components/agent/trace-polish.browser.test.tsx`
   - `desktop/src/shared/components/core/loading-skeleton.browser.test.tsx`
   - `desktop/src/shared/components/core/dialog-close.browser.test.tsx`
   - `tests/e2e/app-shell-trace-motion.spec.ts`、`app-shell-tooltip.spec.ts`、`app-shell-toast.spec.ts`、`app-shell-skeleton.spec.ts`
3. **全量工程门槛**：
   - 根仓库：`pnpm typecheck`、`pnpm lint`、`pnpm lint:architecture`、`pnpm format:check`、`pnpm test`、`pnpm test:performance`、`pnpm build`、`pnpm bundle:check`
   - 桌面端：`pnpm --dir desktop check:web`（含类型、单测、行数检查、Modern 构建与包体预算）

## Non-Goals

- 不引入任何新的第三方动画库（如 Framer Motion / React Spring / Lottie）。
- 不重做现有路由切换架构、不引入 View Transitions API 破坏分屏 Activity 保留策略。
- 不修改现有色彩体系、间距密度或组件业务交互逻辑。
- 不修改 `Skeleton` 的 `pulse` 动画名，以免破坏既有浏览器测试契约。

## Success Criteria

- 常用操作（按钮点击、开关、勾选、菜单/浮层/弹窗/抽屉开合、侧栏与右栏切换、标签与设置导航）具备统一、顺滑、不拖沓的物理减速与微弹性质感。
- 聊天流式体验（正文柔入、代码行柔入、步骤/消息入场、生成状态与吸顶提示、空态引导）丝滑自然且无任何掉帧或排版跳动。
- Web、移动浏览器与桌面三端共享同一套动效源，全部通过构建、包体预算、性能测试与双端自动化验证。
