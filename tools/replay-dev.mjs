import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [surface, portOption] = process.argv.slice(2);
const port = Number(portOption ?? "3210");
if (!["web", "desktop"].includes(surface) || !Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error("用法：node tools/replay-dev.mjs web [port] | desktop");
}
const directory = await realpath(await mkdtemp(join(tmpdir(), "codexly-replay-")));
const replayEnvironment = { CODEXLY_DEV_REPLAY_DATA: directory };

try {
  // 外部回放 Agent 仅注册在本次临时目录，生产宿主不接受脚本注入环境变量。
  const agents = join(directory, "engines/acp/agents");
  await mkdir(agents, { recursive: true });
  await writeFile(
    join(agents, "acp-replay-dev.json"),
    JSON.stringify({
      engine: "acp-replay-dev",
      name: "Replay (dev)",
      command: process.execPath,
      args: [fileURLToPath(new URL("./replay-agent.mjs", import.meta.url))],
      enabled: true,
    }),
  );
  if (surface === "desktop") {
    console.info(`Replay 项目目录：${directory}`);
    const child = spawn(process.execPath, ["scripts/run-tauri.mjs", "dev"], {
      cwd: fileURLToPath(new URL("../desktop/", import.meta.url)),
      env: { ...process.env, ...replayEnvironment },
      stdio: "inherit",
    });
    const forward = (signal) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } else {
    await serveWeb();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

async function serveWeb() {
  const { createRustWebServer } = await import("../.test-dist/rust-web-server.js");
  Object.assign(process.env, replayEnvironment);
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  execFileSync(
    "cargo",
    [
      "run",
      "--manifest-path",
      fileURLToPath(new URL("../crates/Cargo.toml", import.meta.url)),
      "--locked",
      "--example",
      "seed_workspace",
      "--",
      "replay",
      directory,
      workspace,
    ],
    { stdio: "inherit" },
  );
  const server = createRustWebServer(
    {
      workspaceRoots: [workspace],
      staticRoot: fileURLToPath(new URL("../dist/web", import.meta.url)),
    },
    directory,
  );
  try {
    const url = await server.listen({ host: "127.0.0.1", port });
    console.info(`Replay Web: ${url}/p/replay`);
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
      if (process.send) process.once("message", resolve);
      server.stopped.addEventListener("abort", resolve, { once: true });
    });
    server.stopped.throwIfAborted();
  } finally {
    await server.close();
  }
}
