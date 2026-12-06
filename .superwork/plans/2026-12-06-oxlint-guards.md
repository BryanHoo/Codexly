# Feature Implementation Plan

**Goal:** 双端 lint 校验 UI 与测试契约，迁移发现的既有用法

**Suggested Spec Reads:**

- `.superwork/spec/guides/index.md` — 验证入口
- `.superwork/spec/ui/shared/index.md` — 双端复用与交互约束

**Architecture:** 根目录与桌面共用 Oxlint 插件，由现有 lint 命令加载。

**Tech Stack:** Oxlint、JavaScript、TypeScript、React、Vitest

## Global Constraints

- 源码 500 行上限，界面复用共享 UI，验证两端入口。

### Task 1: 锁定 UI 和测试规则

**Files:**

- Create: `tools/oxlint-plugin/index.mjs`, `tools/oxlint-plugin/ui.mjs`, `tools/oxlint-plugin/testing.mjs`
- Modify: `.oxlintrc.json`, `desktop/.oxlintrc.json`, `.github/workflows/desktop-quality.yml`
- Test: `tests/oxlint-plugin.test.ts`

**Interfaces:**

- Consumes: Oxlint jsPlugins
- Produces: codexly 规则命名空间

**Behavior:**

- lint 命中违规语法并允许无障碍标题、内收焦点样式和有追踪信息的测试跳过。

**Stop Conditions:**

- Oxlint CLI 无法加载同一个插件时先定位实际加载错误。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run tests/oxlint-plugin.test.ts`

Expected: CLI 正反例全部通过。

### Task 2: 迁移既有 Tooltip、图标、原子组件和测试

**Files:**

- Modify: `apps/web/src`, `packages/ui/src`, `desktop/src`, `desktop/tests`, `tests/e2e` 中相关调用点。

**Interfaces:**

- Consumes: 共享 Tooltip 与渲染入口
- Produces: 双端现有功能上的共享 Tooltip 与语义图标

**Behavior:**

- 清理已知原生提示与 Sparkles，验证两端 lint、类型以及相关交互。

**Stop Conditions:**

- 登记冲突时继续独立迁移，并记录重叠路径。

- [x] **Task Status:** completed

Run: `pnpm lint && pnpm --dir desktop lint`

Expected: 双端通过项目级规则。

## 验证结果

- 根和桌面 lint、类型、构建与包体检查通过。根格式与架构检查、桌面源码行数检查通过。
- Oxlint CLI 正反例通过 27 项。根全量单元和集成测试通过 3736 项，随后新增规则用例单独通过。桌面单测通过 807 项。
- Web 登录及重连回归共 9 项，覆盖 Chromium、Firefox、WebKit。桌面 Tooltip、连接与历史定向回归 112 项，新增焦点环回归覆盖 Chromium 和 WebKit。
- 修复桌面浏览器全量失败。设置测试点击实际下拉遮罩，历史与 MCP 用例等浮层卸载后再打开菜单。定时任务夹具提供待办数据和订阅，测试服务器结束未模拟的 API WebSocket 握手，解除 WebKit 测试页切换阻塞。
- 官方桌面浏览器 CI 入口首轮通过 364 个测试文件和 1740 项用例，相关 Web 端到端测试通过 21 项。根 `pnpm check` 和桌面 `check:web` 通过。
- 基线记录 337 处既有静态违规，包含原子样式、测试等待、测试跳过和旧渲染入口。
