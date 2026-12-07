# Codexly 工程约束导航

项目覆盖桌面、电脑 Web、移动浏览器，两端通过 ACP 连接智能体。先从 [包与层索引](../index.md) 确认受影响代码，再阅读对应长期契约。

## 跨包约束

- [代码复用](code-reuse-thinking-guide.md)：共享包归属、平台适配及依赖方向。
- [跨层契约](cross-layer-thinking-guide.md)：协议、引擎身份、本地存储和事件链路。
- [跨平台与性能](cross-platform-thinking-guide.md)：桌面平台差异、移动浏览器及性能验证。

- [共享主题与文件配色](theme-design.md)：柔和暗色、GitHub 文件主题与编辑状态验证。

- 应用主动发起的 HTTP 请求使用直连，Node 和 Bun 复用 [直连请求实现](../../../packages/core/src/direct-fetch.ts)，桌面原生客户端与更新器显式禁用自动代理。

## 验证入口

所有命令从仓库根目录运行。包管理器由根 `package.json` 固定为 `pnpm@11.22.0`，工作区由 `pnpm-workspace.yaml` 定义；Bun 只用于编译桌面宿主。

| 范围                  | 命令                                                             | 事实来源                                                           |
| --------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| 增量验证              | `pnpm check:changed`                                             | [贡献指南](../../../CONTRIBUTING.md)、`tools/check-changed.mjs`    |
| TypeScript 单元与集成 | `pnpm test`                                                      | `vitest.config.ts` 覆盖 apps、packages、src 与 tests 根层用例      |
| 类型与边界            | `pnpm typecheck`、`pnpm lint:architecture`                       | `tsconfig.json`、`dependency-cruiser.config.cjs`                   |
| 格式与静态检查        | `pnpm format:check`、`pnpm lint`                                 | 根 `package.json`；桌面由自身检查覆盖                              |
| Web 性能              | `pnpm test:performance`、`pnpm test:performance:browser`         | `vitest.performance.config.ts`、`playwright.performance.config.ts` |
| 构建与发布内容        | `pnpm build`、`pnpm bundle:check`、`pnpm package:check`          | 根 `package.json` 与 tools 校验器；先构建再检查 bundle 和包        |
| Web 工作流            | `pnpm test:e2e`                                                  | `playwright.config.ts`、`tests/e2e`                                |
| ACP 宿主              | `pnpm test:acp-host`                                             | `tools/test-acp-host.mjs` 等编译宿主契约用例                       |
| 桌面单元与浏览器      | `pnpm --dir desktop test:run`、`pnpm --dir desktop test:browser` | `desktop/package.json`、`desktop/vitest.browser.config.ts`         |
| 桌面完整门槛          | `pnpm --dir desktop check`                                       | 包含 `check:web`、`check:rust` 及版本、供应链检查                  |
| 根目录完整门槛        | `pnpm check`                                                     | 包含审计、Schema、格式、静态检查、测试、性能与构建检查             |

根 `pnpm check` 不包含桌面检查及额外浏览器套件，按变更范围补充。桌面 `test` 默认监听，自动化验证使用 `test:run`。

## UI 与测试静态约束

Web、桌面和共享 UI 使用同一套 [Oxlint 规则](../../../tools/oxlint-plugin/index.mjs)。控件提示使用共享 Tooltip，嵌入内容的无障碍名称可以使用原生 `title`。图标应表达具体操作。设置说明按英文 200 字符、中文 80 字计量，混合文案按比例计算。共享原子组件通过公开属性管理尺寸、圆角、内边距和焦点样式，焦点环绘制在组件内部。

测试等待具体状态或事件，时间逻辑使用假时钟。隔离用例上一行写明工单及原因。浏览器组件测试通过 [render-component](../../../desktop/tests/browser/render-component.ts) 获取渲染资源，并在测试作用域内使用 `await using`。历史问题按文件、源码片段和出现次数登记在 [基线](../../../tools/oxlint-plugin/baseline.json)，修正后删除对应记录。

## 长期事实来源

- [ACP 智能体与运行时架构](../../../docs/internals/agent-engines.md)、[三端能力参考](../../../desktop/docs/codexly-capability-matrix.md)。
- [本地目录与任务](../../../docs/internals/local-catalog.md)、[会话加载与性能](../../../docs/internals/conversation-performance.md)。
- [贡献指南](../../../CONTRIBUTING.md)、[文档导航](../../../docs/README.md)、[桌面开发](../../../desktop/docs/development.md)。

关键逻辑和执行边界使用清晰的中文注释。规范应链接真实实现与契约；新增需求的验收条件进入 `prd/`，执行结果进入 `plans/`。
