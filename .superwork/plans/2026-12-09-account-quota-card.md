# Feature Implementation Plan

**Goal:** 双端按 Agent 实际返回的账号额度展示共享卡片。

**Suggested Spec Reads:**

- `.superwork/spec/guides/theme-design.md` 用于共享浮层主题。
- `.superwork/spec/protocol/shared/index.md` 用于可选出参。
- `.superwork/spec/ui/shared/index.md` 用于双端共享控件和回归。

**Architecture:** 原生 ACP 适配器投影可选元数据，共享 React 卡片按内容显示。

**Tech Stack:** TypeScript、React、Vitest

## Global Constraints

- 保持旧响应兼容，两端共用协议和 UI。
- 使用语义设计令牌，额度按账号缓存且请求可取消。

### Task 1: 透传 CodeFree O 账号信息

**Files:**

- Modify: `packages/protocol/src/acp-service.ts`
- Modify: `packages/provider-acp/src/codefree-quota.ts`
- Test: `packages/provider-acp/src/codefree-quota.test.ts`

**Interfaces:**

- Consumes: CodefreeQuotaSnapshot
- Produces: AgentQuotaView 可选等级与工作日限额时段

**Behavior:**

- 保留供应商等级及时段，旧快照及无效时段省略元数据。

**Stop Conditions:**

- 原生接口缺少字段定义时重新核实数据来源。

- [x] **Task Status:** completed

Run: `pnpm test packages/provider-acp/src/codefree-quota.test.ts`

Expected: 新旧原生快照都能生成有效的共享额度响应。

### Task 2: 展示与刷新双端卡片

**Files:**

- Modify: `packages/ui/src/core/agent-quota-control.tsx`
- Modify: `packages/ui/src/core/acp-fast-mode-gate.tsx`
- Test: `desktop/tests/browser/codefree-quota-control.browser.test.tsx`

**Interfaces:**

- Consumes: AgentQuotaView、AcpAgentProfile
- Produces: AgentQuotaControl

**Behavior:**

- 展示有效窗口与元数据，保留零额度和不限额，空数据隐藏入口，允许原位刷新。

**Stop Conditions:**

- 账号切换仍能看到旧额度时修正缓存绑定。

- [x] **Task Status:** completed

Run: `pnpm --dir desktop test:browser codefree-quota-control`

Expected: Chromium 和 WebKit 中两个底栏都能展示和刷新额度，空数据无入口，不限额显示 ∞。
