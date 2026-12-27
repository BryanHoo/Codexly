import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { appRecoveryPlugin } from "../tools/app-recovery-plugin.mjs";
import { projectLanguagePlugin } from "../tools/project-language-plugin.mjs";

const tauriDevHost = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [
    appRecoveryPlugin("desktop"),
    projectLanguagePlugin(),
    react(), tailwindcss(),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      {
        find: /^shiki$/u,
        replacement: fileURLToPath(
          new URL("../packages/ui/src/agent/shiki-bundle.ts", import.meta.url),
        ),
      },
      {
        find: /^shiki\/wasm$/u,
        replacement: fileURLToPath(
          new URL("../packages/ui/src/agent/shiki-bundle.ts", import.meta.url),
        ),
      },
      {
        find: /^@pierre\/theming\/themes$/u,
        replacement: fileURLToPath(
          new URL("../packages/ui/src/agent/pierre-themes.ts", import.meta.url),
        ),
      },
    ],
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: tauriDevHost || false,
    hmr: tauriDevHost
      ? {
          protocol: "ws",
          host: tauriDevHost,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  // 保留 Worker 的动态导入，使用 JS 高亮时无需下载备用 WASM 引擎。
  worker: { format: "es" },
  build: {
    outDir: "dist",
    manifest: true,
    modulePreload: {
      resolveDependencies: (filename, deps, { hostType }) => {
        if (hostType === "html") return deps;
        // 应用入口已加载共享运行时，异步模块继续通过 ESM 复用这些依赖。
        const bootstrapChunk = /^assets\/(?:rolldown-runtime|react-runtime|native-invoke)-/u;
        // 悬停后只预加载源码视图，浮窗其余依赖由模块加载器读取。
        const isPreview = filename.startsWith("assets/message-file-preview-panel-");
        return deps.filter((dep) => isPreview
          ? dep.startsWith("assets/code-block-") || dep.endsWith(".css")
          : !bootstrapChunk.test(dep));
      },
    },
    chunkSizeWarningLimit: 512,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // 宏与专用支持 Grammar 独立加载，避免继续放大主 C++ Chunk。
              includeDependenciesRecursively: false,
              name: "grammar-cpp-support",
              test: /@shikijs[\\/]langs[\\/]dist[\\/](?:cpp-macro|regexp|glsl)\.mjs$/u,
            },
            {
              // React 运行时保持自包含，降低工作台主入口的首屏解析体积。
              includeDependenciesRecursively: false,
              name: "react-runtime",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/u,
            },
          ],
        },
      },
    },
    // Windows 使用 WebView2，其余桌面平台使用 WebKit，避免为无关浏览器额外转译。
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome116" : "safari17.5",
    sourcemap: process.env.TAURI_ENV_DEBUG === "true",
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Windows 的冷启动模块转换也计入首个用例耗时。
    ...(process.platform === "win32" ? { maxWorkers: 2, testTimeout: 15_000 } : {}),
  },
});
