# Codexly 全工作台界面交互精修设计方案

## Goal

在保持 Codexly 现有纯净极简底色（浅色纯白主基底、暗色柔和炭灰）与严格低延迟、低占用、跨端共享契约的前提下，对齐 [shadcn/ui AI Elements](https://ui.shadcn.com/docs/ai-elements) 最新组件规范并参考一线 AI 编程工作台（Linear / Vercel / Claude / Cursor / Codex）的交互细节，系统优化 Web（桌面 + 移动浏览器）与 Tauri 桌面端共享的视觉层次、组件结构、微交互反馈和任务起步体验。

## Suggested Spec Reads

- `.superwork/spec/guides/theme-design.md` — 共享主题令牌、暗色 AA 对比度（4.5:1–12:1）与文件主题边界。
- `.superwork/spec/ui/shared/index.md` — AI Elements 共享底层、Message Scroller、Trace 动画、文件差异卡片、输入框与底栏契约。
- `.superwork/spec/web/frontend/index.md` — Web 与移动浏览器窄屏布局、右栏、来源引用与 E2E 回归边界。
- `.superwork/spec/desktop/frontend/index.md` — 桌面 500 行限制、输入框双层阴影（`composer-ownership.browser.test.tsx`）与底栏契约。

## Existing Context

- **主题与表面**：`packages/ui/src/core/theme-tokens.css` 统一供应两端语义色与阴影，且 `tests/e2e/app-shell-settings-defaults.spec.ts` 与 `desktop/src/shared/components/core/file-theme.browser.test.tsx` 锁定了核心浅/暗基色与对比度门槛。
- **AI Elements 底层**：`packages/ui/src/core` 与 `packages/ui/src/agent` 已具备 `Message`/`Bubble`、`Trace`、`CodeBlock`、`InputGroup`、`Attachment`、`Item`、`Confirmation`、`Context`、`Plan`、`Queue`、`OperationGroup`、`FileDiffCard`、`ChangedFilesCard`、`TurnGenerationStatus` 等组件，但存在以下体验提升空间：
  1. **空态起步体验偏单薄**：`EmptyTimeline` 在 Web 与桌面重复实现，仅有纯图标和下划线项目名（缺少可点击下拉提示），缺少类似 shadcn AI Elements `Suggestions` 的快捷起步建议芯片。
  2. **消息与代码交互反馈不够即时**：消息复制按钮点击后缺少原地 `Copy -> Check` 图标切换反馈；`CodeBlock` 缺少经典顶部标题栏分隔带；用户气泡与助手消息操作栏的视觉节奏可更精致。
  3. **运行中状态与审批层次**：输入框上方的 `TurnGenerationStatus` 为无承载的纯文本行，缺少精致胶囊层次与运行脉冲指示；`Confirmation` 审批卡片在待处理态与已解决态的视觉权重区分不够鲜明；`PromptInput` 拖拽激活态与悬停态描边反馈可更清晰。
  4. **工作台壳层细节**：侧栏任务行缺少清晰的左侧激活态指示条；顶栏任务标题的编辑铅笔图标常驻略显干扰；文档标签栏与吸顶提问条/回到底部按钮的过渡与材质还可进一步细腻化。

## Recommended Approach

采用**共享优先、零新依赖、零逐 Token 额外渲染**的分层精修方案：

1. **共享组件抽离与增强优先留在 `packages/ui`**：所有样式、微动效与新增的 `Suggestions` / `EmptyTimeline` / `MessageCopyAction` 全部沉淀到 `packages/ui/src/agent` 与 `packages/ui/src/core`，Web 与桌面仅做最薄的文案与回调接入，杜绝重复造轮子。
2. **严守既有主题与性能基线**：保留浅色纯白主基底与全部已锁定语义色值，仅通过精细描边、柔和微阴影、状态指示点、精致圆角与纯 CSS 过渡增强层次感；所有动效均使用 GPU 合成属性并严格响应 `prefers-reduced-motion: reduce` 与 `@media (hover: none)` 触屏适配。

## Component Responsibilities and Interfaces

1. **AI Elements 快捷建议与共享空态 (`packages/ui/src/agent/suggestion.tsx`, `packages/ui/src/agent/empty-timeline.tsx`)**
   - `Suggestions` / `Suggestion`：对齐 shadcn/ui AI Elements `Suggestions` 样式（圆角胶囊按钮、细边框、微妙图标、悬停提亮与按压微缩放，窄屏自适应换行无横向溢出）。
   - `EmptyTimeline`：两端共用的精致空态 Hero，包含带细框与微阴影的品牌图标徽章、带 `ChevronDown` 视觉提示的内联项目选择器，以及上下文感知的快捷建议芯片（点击调用 `onSelectSuggestion(prompt)` 填入并聚焦输入框，不自动发送）。
2. **对话流 AI Elements 交互精修 (`packages/ui/src/agent/message.tsx`, `turn-generation-status.tsx`, `confirmation.tsx`, `code-block.tsx`, `conversation-sticky-prompt.tsx`, `agent-ui.css`, `file-diff-card.css`, `packages/ui/src/core/code-block.tsx`, `trace.tsx`, `bubble.tsx`, `message-scroller.tsx`)**
   - `MessageCopyAction`：共享消息复制按钮，支持点击后 2 秒内原地切换为带微动效的 `Check` 图标并更新 `aria-label`（与 `CodeBlockCopyButton` 保持一致体验）。
   - `TurnGenerationStatus`：居中胶囊式状态条（`rounded-pill border border-separator bg-panel/95 shadow-sm` + 柔和脉冲状态点），保持 `data-turn-generation-status` 与单时钟订阅契约不变。
   - `Confirmation`：待审批态增加柔和左侧状态引导线与微阴影强调，已允许/已拒绝态收束为清晰的语义状态反馈。
   - `CodeBlock` & `FileDiffCard` & `Trace`：`CodeBlockHeader` 增加精致顶栏底色与分隔线；`Trace` 优化左侧引导线与过程标题栏悬停态；`Bubble` 优化用户消息圆角与操作栏渐显；`ConversationStickyPrompt` 与 `MessageScrollerButton` 增加微磨砂与清晰按压反馈。
3. **输入工作区精修 (`packages/ui/src/agent/prompt-input.tsx`, `prompt-input-controls.tsx`, `attachments.tsx`, `agent-ui.css`)**
   - 保持 `[data-prompt-input]` 双层零偏移阴影（满足 `composer-ownership.browser.test.tsx` 断言），补充静息细描边、悬停描边加深、拖拽激活态高亮环，以及附件芯片与发送按钮按压微动效。
4. **工作台壳层细节 (`packages/ui/src/core/document-workspace.css`, `split-workspace.css`, `apps/web` & `desktop` 侧栏任务行与顶栏)**
   - 侧栏激活任务行增加精致左侧指示条（不占宽度、零抖动），悬停操作图标过渡平滑；
   - 顶栏任务重命名铅笔图标在精细指针设备上悬停/聚焦时平滑显现，触屏保持可见；
   - 文档工作区标签与右栏收起悬浮按钮增加平滑交互反馈，保持右栏透明背景契约。

## Error Handling

- 消息复制失败仍由调用方 `notifyActionError` 统一提示，且仅在剪贴板写入成功后切换 `Check` 状态，避免误导用户。
- 快捷建议点击时若输入框暂未就绪（`composerRef.current === null`），静默安全返回，不抛出未捕获异常。
- 图标与动效完全遵循 `prefers-reduced-motion: reduce`，禁用环境降级为即时状态切换。

## Verification Strategy

- `packages/ui` 单元测试：`pnpm exec vitest run packages/ui/src`（新增 `suggestion.test.tsx`、`empty-timeline.test.tsx`、`message-copy-action.test.tsx` 与 `turn-generation-status.test.tsx` 覆盖行为与可访问性）。
- 双端类型与架构门禁：`pnpm typecheck`、`pnpm lint:architecture`、`pnpm lint`、`pnpm format:check`。
- 根级单元与 Web 构建/包体检查：`pnpm test`、`pnpm build`、`pnpm bundle:check`。
- 桌面单元、浏览器视觉/布局回归与类型检查：`pnpm --dir desktop test:run`、`pnpm --dir desktop check:web` 及定向浏览器测试（`composer-ownership.browser.test.tsx`、`trace-polish.browser.test.tsx`、`file-theme.browser.test.tsx`、`streaming-file-diff.browser.test.tsx`、`turn-processing-alignment.browser.test.tsx`）。

## Non-Goals

- 不更改核心浅色纯白主基底色值或暗色对比度基线（避免破坏既有视觉契约与 E2E 令牌校验）。
- 不引入新的第三方 UI / 动画依赖包，不改变 ACP 协议、路由结构或后端接口。
- 不修改现有设置弹窗结构、分屏布局算法与底层滚动跟随引擎。

## Success Criteria

1. Web、移动浏览器与桌面端共用同一套升级后的 AI Elements 视觉与交互组件，无重复实现。
2. 新建任务空态展示精致的项目选择器与上下文快捷建议芯片，点击即填入并聚焦输入框，窄屏无横向溢出。
3. 消息复制、代码复制、生成状态胶囊、审批卡片、Trace 步骤、Diff 卡片、PromptInput 拖拽/聚焦态、侧栏激活指示与顶栏重命名均具备清晰细腻的交互反馈。
4. 全部单测、类型检查、架构检查、构建预算及桌面浏览器回归通过。
