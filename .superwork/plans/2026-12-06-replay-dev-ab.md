# Feature Implementation Plan

**Goal:** 在开发环境以真实 ACP 回放零费用会话，并可重复比较浏览器渲染。

**Suggested Spec Reads:**

- `.superwork/spec/guides/cross-layer-thinking-guide.md` 指导共享 ACP 与增量交付边界。
- `.superwork/spec/guides/cross-platform-thinking-guide.md` 指导浏览器与宿主验证。

**Architecture:** 共享目录从显式开发环境发现临时 Agent。隔离的 Web 服务和桌面开发宿主运行同一剧本。基准用真实浏览器顺序执行 A-B-B-A，使用 A/A 测量的波动判断差异。

**Tech Stack:** TypeScript、Node.js、ACP v1、Playwright。

## Global Constraints

- Web 和桌面共用 ACP。开发身份不写入常规 Agent 目录。
- 原始命令输出不进入回合增量。

### Task 1: 开发 Replay

**Files:**

- Modify: `packages/provider-acp/src/agent-catalog.ts`, `desktop/src-tauri/src/infrastructure/app_data.rs`
- Create: `tools/replay-agent.mjs`, `tools/replay-dev.mjs`, `packages/provider-acp/src/dev-replay.ts`
- Test: `packages/provider-acp/src/dev-replay.test.ts`

**Interfaces:**

- Consumes: ACP v1 stdio、共享 Agent 目录。
- Produces: 开发态 `acp-replay-dev` Agent 和本地启动入口。

**Behavior:**

- 常规目录无 Replay。显式启用时可经真实 ACP 握手、执行、授权及取消。

**Stop Conditions:**

- 辅助进程无法通过宿主现有进程管理关闭时，先修正开发进程生命周期。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/provider-acp/src/dev-replay.test.ts`

Expected: Replay 隔离及 ACP 执行用例通过。

### Task 2: 浏览器 A/A 与 A/B

**Files:**

- Create: `tests/performance/replay-ab.mjs`, `tests/performance/replay-render-probe.mjs`
- Test: `tools/replay-ab.test.mjs`
- Modify: `docs/conversation-performance.md`

**Interfaces:**

- Consumes: Replay Web 启动地址、Chromium、真实会话控件。
- Produces: A/A 校准和 A/B 指标报告。

**Behavior:**

- 每组使用新的浏览器上下文顺序完成四次独立测量，校准噪声并记录 React commit 和组件 render 数。

**Stop Conditions:**

- 剧本终态或 React 探针缺失时，测量显式失败。

- [x] **Task Status:** completed

Run: `node --test tools/replay-ab.test.mjs`

Expected: 交替顺序、校准和回归判定用例通过。

### Task 3: 实时命令输出旁路

**Files:**

- Create: `packages/provider-acp/src/command-output.ts`, `packages/server/src/routes/command-output-routes.ts`, `packages/ui/src/agent/live-command-output.tsx`
- Modify: 共享 ACP 投影和运行时、协议、Web 和桌面详情入口、原生附件协议及 Replay 剧本。
- Test: `packages/provider-acp/src/command-output.test.ts`, `tests/performance/replay-ab.mjs`

**Interfaces:**

- Consumes: ACP 工具更新、现有工具详情组件及任务授权边界。
- Produces: 独立日志游标订阅、历史输出附件及 Replay 实时验收。

**Behavior:**

- 工具更新只公布状态和日志引用，原始增量旁路。展开详情补齐缓冲并继续接收，收起停止读取。

**Stop Conditions:**

- 项目归属、游标一致性或关闭时的取消行为尚未验证时保留未完成状态。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run packages/provider-acp/src/command-output.test.ts`

Expected: 旁路、作用域、续读与终态保留的用例通过。

## 验证记录

- 真实 Node ACP 与目录用例通过，Web Chromium 验证了审批、流式回合和展开后请求日志。macOS Tauri 开发窗口启动并通过编译后的 ACP 宿主启动 Replay 子进程。
- 同一 Web 构建跑完两组 A/A 和两组 A/B，每侧执行完整回合和详情读取，报告保存在 `.artifacts/replay-aa.json` 与 `.artifacts/replay-ab.json`。
- `pnpm test` 3756 项通过。类型检查、架构检查、变更文件 lint、Rust check 与格式检查、Web 包体和打包检查均通过。桌面已验证 macOS 开发启动与 ACP 握手。

- 最终 Chromium 构建的 A/A 校准和同构建 A/B 自对比通过。回放逐样本验证了运行中按需读取、关闭退订、事件流正文隔离与历史附件回读。报告为 `.artifacts/replay-live-final-aa.json` 和 `.artifacts/replay-live-final-ab.json`。
- 实时输出测试覆盖任务归属、增量旁路、读请求取消、终态与任务删除。桌面原生取消用例、编译 ACP 宿主测试、两端类型检查、Rust 检查及 Web 包体检查通过。
