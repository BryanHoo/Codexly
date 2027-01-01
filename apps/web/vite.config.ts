import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { appRecoveryPlugin } from "../../tools/app-recovery-plugin.mjs";
import { projectLanguagePlugin } from "../../tools/project-language-plugin.mjs";

// 最低版本同时覆盖 AbortSignal.any()、AbortSignal.timeout()、toSorted() 与 toSpliced()。
export const supportedBrowserTargets = ["chrome116", "firefox124", "safari17.4"] as const;

export default defineConfig({
  plugins: [appRecoveryPlugin(), projectLanguagePlugin(), react(), tailwindcss()],
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      {
        find: /^shiki$/u,
        replacement: fileURLToPath(
          new URL("../../packages/ui/src/agent/shiki-bundle.ts", import.meta.url),
        ),
      },
      {
        find: /^shiki\/wasm$/u,
        replacement: fileURLToPath(
          new URL("../../packages/ui/src/agent/shiki-bundle.ts", import.meta.url),
        ),
      },
      {
        find: /^@pierre\/theming\/themes$/u,
        replacement: fileURLToPath(
          new URL("../../packages/ui/src/agent/pierre-themes.ts", import.meta.url),
        ),
      },
    ],
  },
  // 保留 Worker 的动态导入，使用 JS 高亮时无需下载备用 WASM 引擎。
  worker: { format: "es" },
  build: {
    // Mermaid Core 与 C++ Grammar 是不可继续切分的单模块；传输体积继续由 bundle:check 约束。
    chunkSizeWarningLimit: 700,
    // dist/web 仅包含前端产物；构建前清理旧哈希文件，避免预压缩阶段重复处理历史资源。
    emptyOutDir: true,
    // 现有浏览器最低版本均原生支持 modulepreload，保留预加载并省去兼容脚本。
    modulePreload: { polyfill: false },
    manifest: true,
    outDir: "../../dist/web",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // 宏与专用支持 Grammar 同组，避免它们回指主 C++ Chunk；共享 SQL 继续独立复用。
              includeDependenciesRecursively: false,
              name: "grammar-cpp-support",
              test: /@shikijs[\\/]langs[\\/]dist[\\/](?:cpp-macro|regexp|glsl)\.mjs$/u,
            },
            {
              // React、React DOM 与 Scheduler 组成自包含运行时，避免只拆单包造成依赖回指。
              includeDependenciesRecursively: false,
              name: "react-runtime",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/u,
            },
            {
              // 日期弹层独占 @floating-ui/react；固定为异步组，避免自动共享提升到首屏。
              entriesAware: true,
              includeDependenciesRecursively: true,
              name: "scheduled-task-floating-ui",
              test: /node_modules[\\/]@floating-ui[\\/]react[\\/]/u,
            },
            {
              // 内存工具在入口初始化时使用，独立成块以避开首屏块之间的循环初始化。
              includeDependenciesRecursively: false,
              name: "snapshot-memory",
              test: /[\\/]shared[\\/]memory[\\/]byte-lru\.ts$/u,
            },
            {
              // 合并首屏静态依赖，抵消异步功能增加共享图后产生的细碎 Chunk 与重复压缩开销。
              includeDependenciesRecursively: false,
              maxSize: 480 * 1024,
              name: "initial-deps",
              tags: ["$initial"],
            },
            {
              // 首页只负责选择项目。按布局收拢进入工作台必需的静态模块，避免按每个图标发起独立请求。
              // 让前面的首屏分组先匹配，保留工作台自身的动态入口和按需面板边界。
              includeDependenciesRecursively: true,
              maxSize: 480 * 1024,
              name: "workbench-deps",
              test: /[\\/]features[\\/]workbench[\\/]components[\\/]workbench-shell-layout\.tsx$/u,
            },
          ],
        },
      },
    },
    sourcemap: false,
    target: [...supportedBrowserTargets],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      // 保留浏览器 Host 与 Origin 的一致性，后端继续执行原有同源校验。
      "/v1": { target: "http://127.0.0.1:3210", changeOrigin: false, ws: true },
    },
    strictPort: true,
  },
});
