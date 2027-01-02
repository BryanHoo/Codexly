import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runDirectory = process.env["CODEXLY_E2E_RUN_DIRECTORY"];
if (!runDirectory) throw new Error("缺少 Playwright 构建目录，请通过测试配置启动夹具。");
const { createRustWebServer, registerFixtureAgents } = await import(
  pathToFileURL(join(runDirectory, "dist/rust-web-server.js")).href
);
const persistenceRoot = await mkdtemp(join(tmpdir(), "codexly-e2e-acp-"));
// 模拟真实部署，工作区与私有数据库目录平级，下载仍经过私有路径校验。
const workspace = join(persistenceRoot, "项目 workspace");
const data = join(persistenceRoot, "data");
await Promise.all([mkdir(join(workspace, "示例项目"), { recursive: true }), mkdir(data)]);
const seed = process.platform === "win32" ? "seed_workspace.exe" : "seed_workspace";
execFileSync(join(runDirectory, "dist", seed), ["e2e", data, workspace]);
const staticRoot = join(runDirectory, "dist/web");
const pairingCode = process.env["CODEXLY_E2E_PAIRING_CODE"];
registerFixtureAgents(data, join(runDirectory, "dist/fake-acp-agent.mjs"));
process.env.CODEXLY_COMPILED_ACP_HOST = join(
  runDirectory,
  "dist",
  process.platform === "win32" ? "acp-host.exe" : "acp-host",
);
const server = createRustWebServer(
  {
    staticRoot,
    ...(process.env["CODEXLY_E2E_LOCAL_WORKBENCH"] === "1"
      ? { standaloneCwd: workspace }
      : { workspaceRoots: [workspace] }),
    ...(pairingCode === undefined
      ? {}
      : { access: { pairingCode, sessionTtlMs: 24 * 60 * 60 * 1000 } }),
  },
  data,
  process.env,
);

const close = async () => {
  await server.close();
  await rm(persistenceRoot, { recursive: true, force: true, maxRetries: 5 });
};

const e2ePort = Number.parseInt(process.env["CODEXLY_E2E_PORT"] ?? "0", 10);
const serverUrl = await server.listen({ host: "127.0.0.1", port: e2ePort });
const shutdown = () => {
  process.stdin.off("end", shutdown);
  process.off("SIGINT", shutdown);
  process.off("SIGTERM", shutdown);
  void close().then(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.stdin.once("end", shutdown).resume();
// port: 0 由操作系统原子分配空闲端口，避免并行 worker 之间的端口竞争。
process.stdout.write(`Fake realtime server listening on ${serverUrl}\n`);
