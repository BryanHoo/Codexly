import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runDirectory = process.env["CODEXLY_E2E_RUN_DIRECTORY"];
if (!runDirectory) throw new Error("缺少 Playwright 构建目录，请通过测试配置启动夹具。");
const { createRustWebServer } = await import(
  pathToFileURL(join(runDirectory, "dist/rust-web-server.js")).href
);
const { SqliteStateRepository } = await import(
  pathToFileURL(join(runDirectory, "dist/server.js")).href
);
const persistenceRoot = await mkdtemp(join(tmpdir(), "codexly-e2e-acp-"));
// 模拟真实部署，工作区与私有数据库目录平级，下载仍经过私有路径校验。
const workspace = join(persistenceRoot, "项目 workspace");
const data = join(persistenceRoot, "data");
await Promise.all([mkdir(join(workspace, "示例项目"), { recursive: true }), mkdir(data)]);
const persistence = await SqliteStateRepository.open(join(data, "state-v2.sqlite3"));
const staticRoot = join(runDirectory, "dist/web");
const pairingCode = process.env["CODEXLY_E2E_PAIRING_CODE"];
const project = {
  createdAt: "2026-07-23T00:00:00.000Z",
  id: "codexly",
  name: "Codexly",
  roots: [{ id: "root-codexly", path: workspace }],
};
await persistence.catalog("project.put", {
  id: project.id,
  name: project.name,
  path: workspace,
  createdAt: project.createdAt,
});
await persistence.catalog("task.put", {
  id: "task-realtime",
  projectId: project.id,
  title: "ACP 历史任务",
  cwd: workspace,
  provider: "codex",
  sessionId: "fixture-existing",
  updatedAt: Math.floor(Date.now() / 1_000),
  pinned: false,
  archived: false,
  status: "idle",
});
const server = createRustWebServer(
  {
    staticRoot,
    workspaceRoots: [workspace],
    ...(pairingCode === undefined
      ? {}
      : { access: { pairingCode, sessionTtlMs: 24 * 60 * 60 * 1000 } }),
  },
  data,
  process.env,
  join(runDirectory, "dist/fake-acp-host.mjs"),
);

const close = async () => {
  await server.close();
  await persistence.close();
  await rm(persistenceRoot, { recursive: true, force: true });
};
process.once("SIGINT", () => void close().finally(() => process.exit(0)));
process.once("SIGTERM", () => void close().finally(() => process.exit(0)));

const e2ePort = Number.parseInt(process.env["CODEXLY_E2E_PORT"] ?? "0", 10);
const serverUrl = await server.listen({ host: "127.0.0.1", port: e2ePort });
// port: 0 由操作系统原子分配空闲端口，避免并行 worker 之间的端口竞争。
process.stdout.write(`Fake realtime server listening on ${serverUrl}\n`);
