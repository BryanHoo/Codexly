import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { serveCodefree } from "../../codefree-o-acp/src/codefree-adapter.js";
import type { AcpProcessCommand } from "./process.js";
import { AcpConnection, type AcpClientCallbacks } from "./connection.js";
import { connectCodefree } from "./codefree-client.js";

export async function startCodefreeAdapter(
  spec: AcpProcessCommand,
  callbacks: AcpClientCallbacks = {},
) {
  const outgoing = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const incoming = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const agent = await serveCodefree(
    { readable: outgoing.readable, writable: incoming.writable },
    spec,
  );
  const connection = await AcpConnection.connect(
    { readable: incoming.readable, writable: outgoing.writable },
    callbacks,
  );
  return connectCodefree({ connection, close: agent.close }, {});
}

// 认证与实机测试使用真实 stdio 子进程。各套件隔离产物，避免与并行打包互相覆盖。
export async function buildCodefreeFixture() {
  const { build } = await import("tsup");

  const root = join(import.meta.dirname, "../../codefree-o-acp");
  const outDir = await mkdtemp(join(root, ".test-"));
  try {
    await build({
      // 命名入口按文件路径解析，避免 glob 将 Windows 反斜杠当作转义符。
      entry: { cli: join(root, "src/cli.ts") },
      target: "node22",
      format: ["esm"],
      outDir,
      config: false,
      noExternal: [/^@codexly\//],
      silent: true,
    });
    return {
      cli: join(outDir, "cli.js"),
      cleanup: () => rm(outDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
}
