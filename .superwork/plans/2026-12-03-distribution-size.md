# 缩减发布包与依赖

**Goal:** 缩减 npm 发布包，清理 Web 和桌面的冗余直接依赖。

**Suggested Spec Reads:**

- `.superwork/spec/root/backend/index.md` — npm 发布契约。
- `.superwork/spec/guides/cross-platform-thinking-guide.md` — 双端性能验证。

**Architecture:** 在现有打包边界过滤构建元数据，复用共享 UI 的依赖，用无损 WebP 保留工作台截图。

**Tech Stack:** pnpm、Vite、Node、Vitest、Playwright。

## Global Constraints

- Web 保留原始资源、Brotli 与 gzip 响应，沿用现有体积预算。
- 两端保持现有 Agent 宿主、图表、高亮和编辑功能。
- 早期版本的发布登记予以保留。当前主分支已包含更新版本，修改仅涉及后续发布内容。

### Task 1: 排除内部构建元数据

**Files:**

- Modify: `package.json`
- Modify: `tools/precompress-web-assets.mjs`
- Modify: `tools/verify-package.mjs`
- Modify: `tests/web-precompression.test.ts`
- Modify: `.superwork/spec/root/backend/index.md`

**Interfaces:**

- Consumes: `dist/web/.vite/manifest.json` 和 `pnpm pack` 文件清单。
- Produces: 保留三种资源表示的 npm 包和供本地体积检查读取的 Vite 清单。

**Behavior:**

- Vite 清单仅用于构建检查。预压缩跳过它，发布包过滤它。

**Stop Conditions:**

- 构建清单无法读取或发布包缺少任何 HTML 压缩表示。

- [x] **Task Status:** completed

Run: `pnpm exec vitest run tests/web-precompression.test.ts && pnpm run package:check`

Expected: 预压缩回归和真实打包检查通过。

### Task 2: 缩小 README 截图

**Files:**

- Modify: `package.json`
- Modify: `README.md`
- Modify: `README.en.md`
- Modify: `desktop/README.md`
- Modify: `desktop/README.en.md`
- Modify: `tests/e2e/app-shell-settings-connection.spec.ts`
- Delete: `docs/images/codexly-preview.png`
- Create: `docs/images/codexly-preview.webp`

**Interfaces:**

- Consumes: 用户提供的最新 PNG 工作台截图。
- Produces: 像素一致的无损 WebP 文件和可解析的 README、E2E、发布清单链接。

**Behavior:**

- 双语 README 使用同一张无损 WebP。原来使用截图的背景测试继续验证上传和持久化。

**Stop Conditions:**

- 像素不一致或上传不兼容。

- [x] **Task Status:** completed

Run: `pnpm exec playwright test tests/e2e/app-shell-settings-connection.spec.ts --project chromium --grep 'workbench background|wallpaper'`

Expected: 背景上传与恢复相关用例通过。

### Task 3: 清理应用依赖声明

**Files:**

- Modify: `apps/web/package.json`
- Modify: `desktop/package.json`
- Modify: `desktop/vitest.browser.config.ts`
- Modify: `pnpm-lock.yaml`

**Interfaces:**

- Consumes: 共享 UI 声明及两端各自的测试导入。
- Produces: 无冗余应用声明的 pnpm 工作区。

**Behavior:**

- 删除重复直依赖，测试专用依赖使用开发声明或通过所属工作区预构建。

**Stop Conditions:**

- 任一生产模块无法解析依赖，或浏览器测试预构建失败。

- [x] **Task Status:** completed

Run: `pnpm install --frozen-lockfile --offline && pnpm --dir desktop exec vitest run --config vitest.browser.config.ts src/features/diff/patch-diff-viewer.browser.test.tsx`

Expected: 锁文件一致且桌面差异查看器浏览器测试通过。

## 验证记录

- 预压缩与真实发布校验先复现了清单误收录。调整后保留原始 HTML、Brotli 和 gzip，排除 Vite 清单及其压缩副本。
- 用户提供的新截图为 3100 × 1986。无损 WebP 从 315401 字节减为 63934 字节，解码后 RGBA 哈希一致。Chromium 壁纸上传及恢复测试通过。
- 使用相同构建产物对照打包，npm 包从 8934535 字节降至 8703619 字节，减少 230916 字节（2.58%）。发布文件从 962 项降至 959 项。
- 冻结锁文件安装、根构建、Web 体积和发布校验、桌面 check:web、桌面差异查看器浏览器 6 项、Web 专项 25 项、架构检查及修改文件格式检查通过。
- 根测试 3695 项通过、24 项跳过、1 项失败。CLI Claude 测试在未包含本次优化的隔离副本中复现同一断言失败，重启读取历史时额外启动了一次 Agent。按 Superwork 验收约定保留任务登记。
