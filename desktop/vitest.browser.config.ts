import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "reject-unmocked-api-websockets",
      configureServer(server) {
        server.httpServer?.on("upgrade", (request, socket) => {
          // 组件浏览器测试没有 API 宿主。及时结束握手，避免 WebKit 占住连接并卡住下一个测试页。
          if (request.url?.startsWith("/v1/")) {
            // 页面销毁可能在 404 握手结束前重置连接。仅处理已拒绝的 API 连接，保留其他错误。
            socket.once("error", (error: NodeJS.ErrnoException) => {
              if (error.code !== "ECONNRESET") throw error;
            });
            socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          }
        });
      },
    },
  ],
  // WebKit 测试实例需要将 await using 降级为 try/finally。
  oxc: { target: "es2023" },
  optimizeDeps: {
    // 提前打包共享 Tooltip 和懒加载面板，避免中途重新优化依赖、重载页面并重复加载 React。
    include: [
      "@wdio/tauri-plugin",
      "@tauri-apps/api/mocks",
      "@tauri-apps/api/webview",
      "@tauri-apps/api/core",
      "@sinclair/typebox",
      "@sinclair/typebox/value",
      "@codexly/ui > clsx",
      "lucide-react",
      "radix-ui",
      "@codexly/ui > tailwind-merge",
      "vitest-browser-react",
      "zustand/vanilla",
      "@codexly/ui > @pierre/diffs/worker",
      "@codexly/ui > @codemirror/search",
      "@codexly/ui > @codemirror/merge",
      "@codexly/ui > @codemirror/autocomplete",
      "@tanstack/react-virtual",
      "@codexly/ui > @base-ui/react/tooltip",
      "@codexly/ui > @base-ui/react/toast",
      "@codexly/ui > @base-ui/react/dialog",
      "@codexly/ui > @base-ui/react/select",
      "@codexly/ui > @base-ui/react/drawer",
      "radix-ui/popover",
      "@codexly/ui > cmdk",
      "radix-ui/tabs",
      "zustand/react/shallow",
      "@xterm/xterm",
      "@xterm/addon-fit",
      "@xterm/addon-webgl",
      "@codexly/ui > marked",
      "@codexly/ui > react-zoom-pan-pinch",
      // 双端时间线共用此浏览器套件；从 Web 包定位其私有依赖，避免中途预打包重载 React。
      "../../apps/web > mdast-util-from-markdown",
      "../../apps/web > mdast-util-to-string",
      "@codexly/ui > @streamdown/mermaid",
    ],
  },
  resolve: {
    alias: [{ find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) }],
  },
  test: {
    setupFiles: ["./tests/browser/setup.ts"],
    // Keep both engines within desktop/WSL memory limits so layout checks get rendering time.
    maxWorkers: 2,
    browser: {
      enabled: true,
      headless: true,
      instances: [{ browser: "chromium" }, { browser: "webkit" }],
      provider: playwright(),
      viewport: { height: 900, width: 1_440 },
    },
    // 跨端壳层回归放在测试目录，避免两端 Router 注册类型进入同一个应用类型检查。
    include: ["src/**/*.browser.test.tsx", "tests/browser/**/*.browser.test.tsx"],
  },
});
