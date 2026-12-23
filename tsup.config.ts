import { defineConfig, type Options } from "tsup";

const shared: Options = {
  bundle: true,
  external: ["sharp", "better-sqlite3"],
  // 历史会话恢复按需加载 node:sqlite。去掉前缀会让 Node 尝试查找同名 npm 包。
  removeNodeProtocol: false,
  define: {
    CODEXLY_RELEASE_BUILD: JSON.stringify(process.env["CODEXLY_RELEASE_BUILD"] === "1"),
  },
  dts: false,
  esbuildOptions(options) {
    // 存储依赖仍包含 CommonJS 动态 require，ESM bundle 通过 Node 标准桥接加载内置模块。
    options.banner = {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    };
    options.alias = {
      ...options.alias,
      "@codexly/protocol/acp-capabilities": "./packages/protocol/src/acp-capabilities.ts",
      "@codexly/protocol/application-generation":
        "./packages/protocol/src/application-generation.ts",
      "@codexly/protocol/application-preferences":
        "./packages/protocol/src/application-preferences.ts",
      "@codexly/provider-acp": "./packages/provider-acp/src/index.ts",
      "@codexly/protocol/acp-plan-api": "./packages/protocol/src/acp-plan-api.ts",
      "@codexly/protocol/acp-scheduled-plan": "./packages/protocol/src/acp-scheduled-plan.ts",
      "@codexly/protocol/task-queue-storage": "./packages/protocol/src/task-queue-storage.ts",
      "@codexly/core/persistent-historical-attachment-store":
        "./packages/core/src/persistent-historical-attachment-store.ts",
      "@codexly/core/historical-attachment-worker-pool":
        "./packages/core/src/historical-attachment-worker-pool.ts",
      "@codexly/core/historical-attachment-files":
        "./packages/core/src/historical-attachment-files.ts",
      "@codexly/core/app-storage-paths": "./packages/core/src/app-storage-paths.ts",
      "@codexly/core/file-task-queue": "./packages/core/src/file-task-queue.ts",
      "@codexly/core/task-attachments": "./packages/core/src/task-attachments.ts",
      "@codexly/core/persistent-task-queue": "./packages/core/src/persistent-task-queue.ts",
      "@codexly/core": "./packages/core/src/index.ts",
      "@codexly/protocol": "./packages/protocol/src/index.ts",
      "@codexly/server": "./packages/server/src/index.ts",
    };
  },
  format: ["esm"],
  minify: true,
  platform: "node",
  sourcemap: false,
  splitting: true,
  target: "node24",
  treeshake: true,
};

export default defineConfig([
  {
    ...shared,
    outDir: "dist",
    clean: ["!web/**"],
    entry: {
      cli: "src/cli.ts",
      "package-update-command": "src/package-update-command.ts",
    },
  },
  {
    ...shared,
    // 回放、集成测试和发布校验需要独立的 JS 入口，避免测试依赖进入 npm 共享分块。
    outDir: ".test-dist",
    clean: true,
    entry: {
      "rust-web-server": "src/rust-web-server.ts",
      "sqlite-state-worker": "packages/server/src/sqlite-state-worker.js",
      server: "packages/server/src/sqlite-state-repository.ts",
      acp: "packages/provider-acp/src/index.ts",
      "historical-attachment-worker": "packages/core/src/historical-attachment-worker.js",
    },
  },
]);
