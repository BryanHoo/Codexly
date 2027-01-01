import { resolve } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Options } from "@wdio/types";

const executable = process.platform === "win32" ? "codexly.exe" : "codexly";
const targetPath =
  process.platform === "darwin" ? ["target", "aarch64-apple-darwin"] : ["target"];
const buildProfile = process.env.CODEAGENT_WEBVIEW_RELEASE === "1" ? "release" : "debug";
const appBinaryPath = process.env.CODEAGENT_WEBVIEW_APP_BINARY
  ? resolve(process.env.CODEAGENT_WEBVIEW_APP_BINARY)
  : resolve("src-tauri", ...targetPath, buildProfile, executable);
const performanceEnabled = process.env.CODEAGENT_WEBVIEW_PERFORMANCE_TEST === "1";
const testRoot = mkdtempSync(resolve(tmpdir(), "codexly-wdio-"));

export const config: Options.Testrunner = {
  bail: 0,
  onPrepare() {
    // 启动器与测试进程各自加载配置。只传递启动器实际使用的隔离目录，禁止回退到用户数据。
    process.env.CODEXLY_WDIO_DATA = resolve(testRoot, "data");
    process.env.CODEXLY_WDIO_APP = appBinaryPath;
  },
  capabilities: [
    {
      browserName: "tauri",
      "tauri:options": { application: appBinaryPath },
    },
  ],
  connectionRetryCount: 1,
  connectionRetryTimeout: 90_000,
  framework: "mocha",
  logLevel: "warn",
  maxInstances: 1,
  // WDIO 在执行 hook 前捕获超时；hook 内 this.timeout 无法延长外层计时器。
  // 仅真实运行时模式预留受控下载窗口，普通交互与性能测试仍保持一分钟上限。
  mochaOpts: { timeout: 60_000, ui: "bdd" },
  reporters: ["spec"],
  runner: "local",
  services: [
    [
      "@wdio/tauri-service",
      {
        appBinaryPath,
        captureBackendLogs: true,
        driverProvider: "embedded",
        env: {
          CODEAGENT_WEBVIEW_TEST: "1",
          // 原生测试也会在窗口创建前迁移数据库。隔离旧版锁、用户任务和计划。
          CODEXLY_DEV_REPLAY_DATA: resolve(testRoot, "data"),
          CODEX_HOME: resolve(testRoot, ".codex"),
          // A shared WebView2 profile can reuse the installed app's browser/GPU
          // processes, contaminating resource measurements and test isolation.
          ...(process.platform === "win32" ? { WEBVIEW2_USER_DATA_FOLDER: resolve(testRoot, "WebView2") } : {}),
        },
      },
    ],
  ],
  specs: performanceEnabled
    ? ["./tests/webview/performance.spec.ts"]
    : ["./tests/webview/daemon.spec.ts", "./tests/webview/critical-flows.spec.ts", "./tests/webview/clipboard.spec.ts", ...(process.platform === "linux" ? ["./tests/webview/linux-autostart.spec.ts"] : [])],
  waitforTimeout: 10_000,
};
