#!/usr/bin/env node
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import { spawnSync } from "node:child_process";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { CodefreeStartupTimeout } from "./codefree-server.js";
import { connectAcpLifetime } from "../../provider-acp/src/process-lifetime.js";
import { serveCodefree } from "./codefree-adapter.js";

const command =
  process.env["CODEFREE_O_PATH"] ??
  createRequire(import.meta.url).resolve("@srdcloud/codefree-o/bin/codefree-o.exe");
if (process.argv[2] === "models") {
  // 设置预览不创建会话，也不启动常驻服务。
  process.exitCode =
    spawnSync(command, ["models"], { stdio: "inherit", windowsHide: true, timeout: 4500 }).status ??
    1;
} else {
  const lifetime = new AbortController();
  const stopped = Promise.withResolvers<undefined>();
  const stop = () => {
    stopped.resolve(undefined);
    lifetime.abort();
  };
  process.stdin.once("end", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    // Rust 非正常退出也会关闭生命周期通道，连接完成后再启动原生服务。
    await connectAcpLifetime(process.env["CODEXLY_ACP_LIFETIME_SOCKET"]);
    const agent = await serveCodefree(
      ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
      { command, args: process.argv.slice(2), cwd: process.cwd() },
      { signal: lifetime.signal, onStderrLine: (line) => process.stderr.write(line + "\n") },
    );
    try {
      await Promise.race([agent.closed, stopped.promise]);
    } finally {
      await agent.close();
    }
  } catch (error) {
    if (!lifetime.signal.aborted) {
      process.stderr.write(
        error instanceof CodefreeStartupTimeout
          ? error.message + "\n"
          : "CodeFree O ACP 启动或连接失败\n",
      );
      process.exitCode = 1;
    }
  } finally {
    process.stdin.destroy();
  }
}
