import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [surface, portOption] = process.argv.slice(2);
const port = Number(portOption ?? "3210");
if (!["web", "desktop"].includes(surface) || !Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error("用法：node tools/replay-dev.mjs web [port] | desktop");
}
const directory = await realpath(await mkdtemp(join(tmpdir(), "codexly-replay-")));
const replayEnvironment = {
  CODEXLY_DEV_REPLAY_NODE: process.execPath,
  CODEXLY_DEV_REPLAY_SCRIPT: fileURLToPath(new URL("./replay-agent.mjs", import.meta.url)),
  CODEXLY_DEV_REPLAY_DATA: directory,
};

try {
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
  const { SqliteStateRepository } = await import("../.test-dist/server.js");
  Object.assign(process.env, replayEnvironment);
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const state = await SqliteStateRepository.open(join(directory, "state-v2.sqlite3"), {
    workerUrl: new URL("../.test-dist/sqlite-state-worker.js", import.meta.url),
  });
  const server = createRustWebServer(
    {
      workspaceRoots: [workspace],
      staticRoot: fileURLToPath(new URL("../dist/web", import.meta.url)),
    },
    directory,
  );
  try {
    await state.catalog("project.put", {
      id: "replay",
      name: "Replay",
      path: workspace,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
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
    await state.close();
  }
}
