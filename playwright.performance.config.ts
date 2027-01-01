import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  globalSetup: "./tools/prepare-e2e.mjs",
  testDir: "./tests/performance",
  // 同目录的 *.performance.test.ts 由 Vitest 运行，不能在浏览器测试收集时加载。
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  forbidOnly: true,
  outputDir: ".artifacts/playwright-performance",
  reporter: "list",
  retries: 0,
  timeout: 600_000,
  workers: 1,
  use: {
    locale: "zh-CN",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium-performance",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
