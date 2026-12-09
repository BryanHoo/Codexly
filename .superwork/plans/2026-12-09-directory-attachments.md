# 文件夹附件实施计划

**Goal:** 在 Web 与桌面聊天中选择宿主目录，从桌面原生拖入目录，并按 ACP 会话能力声明额外工作区。

**Suggested Spec Reads:**

- `.superwork/spec/core/shared/index.md` 约束 ACP 恢复及附件。
- `.superwork/spec/desktop/frontend/index.md` 约束原生拖放。
- `.superwork/spec/protocol/shared/index.md` 约束双端一致性。

**Architecture:** 附件存储持有宿主路径元数据，共享适配器发送原路径链接。

**Tech Stack:** TypeScript、React、Rust、Tauri、ACP v1。

## Global Constraints

- 文件夹不复制内容。未声明额外目录能力时继续发送，由 Agent 发起审批。
- 附件身份沿用项目和任务归属，绑定原生会话期间使用任务锁。

### Task 1: 共享 ACP 目录链接

**Files:**

- Modify: `packages/core/src/agent-provider.ts`
- Modify: `packages/provider-acp/src/turn-input.ts`
- Test: `packages/provider-acp/src/turn-input.test.ts`

**Interfaces:**

- Consumes: `AgentProviderTurnInput`
- Produces: `ContentBlock` 目录链接

**Behavior:**

- 保留目录原路径，只生成一个资源链接。

**Stop Conditions:**

- 目录目标无法表示为宿主文件 URI。

- [x] **Task Status:** completed

Run: `pnpm test packages/provider-acp/src/turn-input.test.ts`

Expected: 目录引用编码路径且源目录内容不复制。

验证通过。目录单独发送使用原路径，含中文和 URL 保留字符的路径正确编码。

### Task 2: 双端目录附件

**Files:**

- Modify: `packages/protocol/src/agent-attachments.ts`
- Modify: `packages/server/src/routes/project-file-routes.ts`
- Modify: `packages/server/src/provider-turn-input-resolver.ts`
- Modify: `packages/core/src/task-attachments.ts`
- Modify: `desktop/src-tauri/src/application/acp_input.rs`
- Modify: `desktop/src/platform/tauri/attachment-drop.ts`
- Modify: `desktop/src/features/workbench/components/host-attachment-picker-dialog.tsx`
- Modify: `apps/web/src/features/workbench/components/host-attachment-picker-dialog.tsx`
- Test: `packages/server/src/app-attachments.test.ts`

**Interfaces:**

- Consumes: `importHostAttachment`
- Produces: 带项目归属的目录附件和本地路径

**Behavior:**

- 从宿主选择目录和原生拖放获得目录附件，支持正常发送及恢复。

**Stop Conditions:**

- 目录引用无法和普通上传字节隔离或保留归属。

- [x] **Task Status:** completed

Run: `pnpm test packages/server/src/app-attachments.test.ts`

Expected: 导入及发送目录只传引用，原有附件行为通过。

验证通过。Web 附件入口、桌面 Chromium 和 WebKit 选择器、Tauri 拖放适配及 Rust 路径和项目归属回归均通过。

### Task 3: 会话额外目录

**Files:**

- Modify: `packages/provider-acp/src/provider.ts`
- Modify: `packages/provider-acp/src/session-loading.ts`
- Test: `packages/provider-acp/src/provider.test.ts`

**Interfaces:**

- Consumes: Agent 握手能力及已提交的目录引用
- Produces: ACP 会话生命周期请求中的完整额外目录列表

**Behavior:**

- 只有声明能力的 Agent 收到会话目录声明，普通目录链接都正常发送。

**Stop Conditions:**

- 会话变更影响正在运行的回合或历史回放。

- [x] **Task Status:** completed

Run: `pnpm test packages/provider-acp/src/provider.test.ts`

Expected: 握手能力决定是否声明目录，已有会话可以恢复目录列表。

验证通过。测试覆盖能力缺失、恢复完整目录列表、同一会话补充目录和队列路径往返。
