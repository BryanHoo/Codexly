import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { AcpAgentCatalog } from "./agent-catalog.js";
import type { AcpClientCallbacks } from "./connection.js";
import { AcpProcess } from "./process.js";

test("只在开发进程公布 Replay，经 ACP 发送完整剧本且不保存目录注册", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-replay-test-"));
  const engine = "acp-replay-dev";
  const args = [fileURLToPath(new URL("../../../tools/replay-agent.mjs", import.meta.url))];
  const environment = {
    CODEXLY_DEV_REPLAY_NODE: process.execPath,
    CODEXLY_DEV_REPLAY_SCRIPT: args[0],
  };
  const dev = new AcpAgentCatalog(directory, {}, undefined, environment);
  const normal = new AcpAgentCatalog(directory, {}, undefined, {});
  try {
    expect((await normal.list(false)).agents.some((agent) => agent.engine === engine)).toBe(false);
    await expect(normal.command(engine)).rejects.toThrow("启用");
    expect((await dev.list(false)).agents).toContainEqual(
      expect.objectContaining({
        engine,
        enabled: true,
        name: "Replay (dev)",
      }),
    );
    const command = await dev.command(engine);
    expect(command).toEqual({ command: process.execPath, args });
    await expect(dev.command("codex")).rejects.toThrow("本地剧本");
    const onUpdate = vi.fn<NonNullable<AcpClientCallbacks["onUpdate"]>>();
    const requestPermission = vi.fn<NonNullable<AcpClientCallbacks["requestPermission"]>>(() =>
      Promise.resolve({ outcome: { outcome: "selected", optionId: "allow" } }),
    );
    const processHandle = await AcpProcess.start(
      { ...command, cwd: directory },
      {
        onUpdate,
        requestPermission,
      },
    );
    try {
      const { sessionId, configOptions } = await processHandle.connection.newSession({
        cwd: directory,
        mcpServers: [],
      });
      expect(configOptions[0]?.currentValue).toBe("showcase");
      const result = await processHandle.connection.prompt({
        sessionId,
        prompt: [{ type: "text", text: "Replay showcase" }],
      });
      expect(result.stopReason).toBe("end_turn");
      expect(requestPermission).toHaveBeenCalledTimes(1);
      const updates = onUpdate.mock.calls.map(([notice]) => notice.update.sessionUpdate);
      expect(updates).toEqual(
        expect.arrayContaining([
          "agent_thought_chunk",
          "plan",
          "tool_call",
          "tool_call_update",
          "agent_message_chunk",
        ]),
      );
      expect(JSON.stringify(onUpdate.mock.calls)).toContain("Replay showcase complete");
    } finally {
      await processHandle.close();
    }
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await Promise.all([dev.close(), normal.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});
