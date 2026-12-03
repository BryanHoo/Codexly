#!/usr/bin/env node

import { runCli } from "./cli-command.js";
import { writeSync } from "node:fs";

process.on("uncaughtExceptionMonitor", (_error, origin) => {
  // 保留 Node 原本的退出语义。崩溃边界只能同步写，且不复制异常正文。
  try {
    writeSync(
      2,
      JSON.stringify({ event: "web_app_uncaught_exception", phase: origin, pid: process.pid }) +
        "\n",
    );
  } catch {
    // stderr 已关闭时，继续交由运行时处理原始异常。
  }
});

process.exitCode = await runCli(process.argv.slice(2));
