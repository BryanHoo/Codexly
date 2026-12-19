import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startCodefreeAdapter } from "./codefree-test-support.js";
import {
  startCodefreeServer,
  type CodefreeServer,
} from "../../codefree-o-acp/src/codefree-server.js";
import { applyAcpConfig } from "./configuration.js";
import { AcpSettingsStore } from "./settings-store.js";
import { AcpStartupConfig } from "./startup-config.js";
import { initializeStartupAwareSession } from "./startup-config-runtime.js";

vi.mock("../../codefree-o-acp/src/codefree-server.js", () => ({ startCodefreeServer: vi.fn() }));

it("项目连接保留旧会话，新任务可选用更新后的原生模型并发送", async () => {
  const cwd = await realpath(process.cwd());
  const records = new Map<string, { id: string; directory: string }>();
  const backend = (model: string) => {
    const prompts = vi.fn();
    const exited = Promise.withResolvers<undefined>();
    const close = vi.fn(() => {
      exited.resolve(undefined);
      return exited.promise;
    });
    const server = {
      version: "1.11.2",
      authenticated: true,
      signal: new AbortController().signal,
      exited: exited.promise,
      close,
      json(path: string) {
        if (path === "/config/providers")
          return Promise.resolve({
            providers: [{ id: "codefree", models: { [model]: { name: model } } }],
            default: {},
          });
        if (path === "/agent" || path === "/command") return Promise.resolve([]);
        if (path === "/mcp") return Promise.resolve({});
        if (path === "/session") {
          const record = { id: String(records.size + 1), directory: cwd };
          records.set(record.id, record);
          return Promise.resolve(record);
        }
        return Promise.resolve(records.get(path.split("/").at(-1) ?? ""));
      },
      request(path: string, _cwd: string, body?: unknown) {
        if (path === "/event")
          return Promise.resolve(
            new Response(
              Array.from(
                records.keys(),
                (sessionID) =>
                  "data:" + JSON.stringify({ type: "session.idle", properties: { sessionID } }),
              ).join("\n\n") + "\n\n",
            ),
          );
        if (path.endsWith("/prompt_async")) prompts(path, body);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    } as unknown as CodefreeServer;
    return { server, prompts, close };
  };
  const old = backend("old");
  const fresh = backend("new");
  const settingsDir = await mkdtemp(join(tmpdir(), "codefree-model-refresh-"));
  const settings = new AcpSettingsStore(settingsDir);
  const engine = "acp-codefree-o";
  const defaults = await settings.update(engine, (current) => ({
    ...current,
    configured: true,
    values: { model: "codefree/new" },
  }));
  const initialize = initializeStartupAwareSession(
    new AcpStartupConfig(settingsDir, () => Promise.resolve("test")),
    settings,
    engine,
  );
  vi.mocked(startCodefreeServer)
    .mockResolvedValueOnce(old.server)
    .mockResolvedValueOnce(fresh.server);
  const handle = await startCodefreeAdapter({ command: "codefree-o", args: ["serve"], cwd });
  const { connection } = handle;
  const prompt = [{ type: "text" as const, text: "测试" }];
  try {
    const existing = await connection.newSession({ cwd, mcpServers: [] });
    const draft = await connection.newSession({ cwd, mcpServers: [] });
    const retry = await connection.newSession({ cwd, mcpServers: [] });
    await expect(
      connection.setConfigOption(existing.sessionId, "model", "codefree/removed"),
    ).rejects.toMatchObject({ code: -32602, message: "Invalid params: CodeFree O 模型不可用" });
    expect(connection.readSessionState(existing.sessionId).configOptions).toContainEqual(
      expect.objectContaining({ id: "model", currentValue: "codefree/old" }),
    );
    await applyAcpConfig(connection, draft.sessionId, draft.configOptions, {
      model: "codefree/new",
    });
    await connection.prompt({ sessionId: draft.sessionId, prompt });
    expect(fresh.prompts).toHaveBeenCalledExactlyOnceWith(
      "/session/" + draft.sessionId + "/prompt_async",
      expect.objectContaining({ model: { providerID: "codefree", modelID: "new" } }),
    );
    expect(old.close).not.toHaveBeenCalled();
    await connection.prompt({ sessionId: existing.sessionId, prompt });
    expect(old.prompts).toHaveBeenCalledOnce();
    const retried = await initialize(connection, retry.sessionId, retry.configOptions, {
      ...defaults,
      values: { model: "codefree/old" },
    });
    expect(retried).toContainEqual(expect.objectContaining({ currentValue: "codefree/new" }));
    const next = await connection.newSession({ cwd, mcpServers: [] });
    expect(next.configOptions).toContainEqual(
      expect.objectContaining({ currentValue: "codefree/new" }),
    );
    await connection.closeSession(existing.sessionId);
    expect(old.close).toHaveBeenCalledOnce();
  } finally {
    await Promise.all([handle.close(), rm(settingsDir, { recursive: true, force: true })]);
  }
});
