import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";

export const vitestAliases = {
  "@codexly/protocol/acp-capabilities": fileURLToPath(
    new URL("./packages/protocol/src/acp-capabilities.ts", import.meta.url),
  ),
  "@codexly/protocol/application-preferences": fileURLToPath(
    new URL("./packages/protocol/src/application-preferences.ts", import.meta.url),
  ),
  "@codexly/protocol/acp-plan-api": fileURLToPath(
    new URL("./packages/protocol/src/acp-plan-api.ts", import.meta.url),
  ),
  "@codexly/protocol/acp-scheduled-plan": fileURLToPath(
    new URL("./packages/protocol/src/acp-scheduled-plan.ts", import.meta.url),
  ),
  "@codexly/protocol/acp-config-validation": fileURLToPath(
    new URL("./packages/protocol/src/acp-config-validation.ts", import.meta.url),
  ),
  "@codexly/client/runtime": fileURLToPath(
    new URL("./packages/client/src/runtime", import.meta.url),
  ),
  "@codexly/client": fileURLToPath(new URL("./packages/client/src/index.ts", import.meta.url)),
  "@codexly/protocol": fileURLToPath(new URL("./packages/protocol/src/index.ts", import.meta.url)),
};

export default defineConfig({
  resolve: {
    alias: vitestAliases,
  },
  test: {
    // 原生子进程和多实例集成测试需容纳 Windows CI 的冷启动与磁盘抖动。
    // 同时放宽清理钩子的预算；性能门槛仍由独立性能配置及用例断言约束。
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      // Rust 迁移后按保留文件的整数基线分别约束逻辑和组件，避免两类代码占比变化掩盖回退。
      thresholds: {
        branches: 55,
        functions: 54,
        lines: 63,
        statements: 61,
        "**/*.ts": { branches: 72, functions: 78, lines: 81, statements: 79 },
        "**/*.tsx": { branches: 40, functions: 36, lines: 42, statements: 40 },
        "apps/web/src/features/workbench/components/workbench-composer-submission.ts": {
          branches: 40,
          functions: 60,
          lines: 60,
          statements: 60,
        },
      },
    },
    exclude: [...configDefaults.exclude, "**/*.performance.test.{ts,tsx}"],
    include: ["{apps,packages,src}/**/*.test.{ts,tsx}", "tests/*.test.ts", "evals/*.test.ts"],
    // 本地 Windows 同样限制并发，避免子进程启动争抢资源导致集成用例超时。
    ...(process.platform === "win32" ? { maxWorkers: 2 } : {}),
    // CI 使用线程池避免为每个隔离测试文件重复创建子进程，并限制托管 runner 的并发开销。
    ...(process.env["CI"] ? { maxWorkers: 2, pool: "threads" } : {}),
    passWithNoTests: true,
    restoreMocks: true,
  },
});
