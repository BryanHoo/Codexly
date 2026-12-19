import { realpath } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import type { AcpClientCallbacks } from "./connection.js";
import { startCodefreeAdapter } from "./codefree-test-support.js";
import {
  startCodefreeServer,
  type CodefreeServer,
} from "../../codefree-o-acp/src/codefree-server.js";

vi.mock("../../codefree-o-acp/src/codefree-server.js", () => ({ startCodefreeServer: vi.fn() }));

it("公布审批策略，按会话保存和恢复，并只回应当前回合的原生审批", async () => {
  const cwd = await realpath(process.cwd());
  const sessionId = "ses_test";
  const record = {
    id: sessionId,
    directory: cwd,
    metadata: { existing: "保留" } as Record<string, unknown>,
    permission: [{ permission: "edit", pattern: "private/*", action: "deny" }],
  };
  const json = vi.fn((path: string, _cwd: string, _body?: unknown) => {
    if (path === "/config/providers") return Promise.resolve({ providers: [], default: {} });
    if (path === "/agent") return Promise.resolve([{ name: "build", mode: "primary" }]);
    if (path === "/command") return Promise.resolve([]);
    if (path === "/mcp") return Promise.resolve({});
    if (path === "/session" || path === "/session/" + sessionId) {
      return Promise.resolve(structuredClone(record));
    }
    if (path.endsWith("/reply")) return Promise.resolve(true);
    throw new Error("Unexpected request " + path);
  });
  const stream = [
    { type: "permission.asked", properties: { sessionID: "ses_other", id: "other" } },
    {
      type: "permission.asked",
      properties: {
        sessionID: sessionId,
        id: "ask",
        permission: "bash",
        patterns: ["pwd"],
        always: ["pwd"],
      },
    },
    { type: "session.idle", properties: { sessionID: sessionId } },
  ]
    .map((event) => "data:" + JSON.stringify(event) + "\n\n")
    .join("");
  const exited = Promise.withResolvers<undefined>();
  vi.mocked(startCodefreeServer).mockResolvedValue({
    json,
    request: (
      path: string,
      _cwd: string,
      body?: unknown,
      _signal?: AbortSignal,
      method?: string,
    ) => {
      if (method === "PATCH") {
        record.metadata = (body as { metadata: typeof record.metadata }).metadata;
        return Promise.resolve(Response.json(record));
      }
      return Promise.resolve(new Response(path === "/event" ? stream : null));
    },
    signal: new AbortController().signal,
    exited: exited.promise,
    version: "1.11.2",
    authenticated: true,
    close: () => {
      exited.resolve(undefined);
      return exited.promise;
    },
  } as unknown as CodefreeServer);
  const requestPermission = vi.fn<NonNullable<AcpClientCallbacks["requestPermission"]>>(() =>
    Promise.resolve({ outcome: { outcome: "selected", optionId: "always" } } as const),
  );
  const handle = await startCodefreeAdapter(
    { command: "codefree-o", args: ["serve"], cwd },
    { requestPermission },
  );
  const { connection } = handle;
  const readPolicy = () =>
    connection
      .readSessionState(sessionId)
      .configOptions.find((option) => option.id === "approval_policy")?.currentValue;
  const prompt = () =>
    connection.prompt({ sessionId, prompt: [{ type: "text", text: "查看工作目录" }] });
  try {
    await connection.newSession({ cwd, mcpServers: [] });
    expect(readPolicy()).toBe("ask");
    await prompt();
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledWith(
      "/permission/ask/reply",
      cwd,
      { reply: "always" },
      expect.any(AbortSignal),
    );
    const policies = [
      ["auto", "once"],
      ["never", "once"],
      ["reject", "reject"],
    ] as const;
    for (const [policy, reply] of policies) {
      await connection.setConfigOption(sessionId, "approval_policy", policy);
      await connection.closeSession(sessionId);
      await connection.resumeSession({ cwd, sessionId });
      expect(readPolicy()).toBe(policy);
      await prompt();
      expect(json).toHaveBeenCalledWith(
        "/permission/ask/reply",
        cwd,
        { reply },
        expect.any(AbortSignal),
      );
    }
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(record.metadata["existing"]).toBe("保留");
    expect(record.permission).toEqual([
      { permission: "edit", pattern: "private/*", action: "deny" },
    ]);
    expect(json.mock.calls.some(([path]) => path === "/permission/other/reply")).toBe(false);

    await connection.setConfigOption(sessionId, "approval_policy", "ask");
    json.mockClear();
    const waiting = Promise.withResolvers<AbortSignal>();
    requestPermission.mockImplementationOnce((_request, signal) => {
      waiting.resolve(signal);
      return new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve({ outcome: { outcome: "cancelled" } });
          },
          { once: true },
        );
      });
    });
    const running = prompt();
    const pendingSignal = await waiting.promise;
    await connection.setConfigOption(sessionId, "approval_policy", "never");
    await expect.poll(() => pendingSignal.aborted).toBe(true);
    await expect(running).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(json).toHaveBeenCalledWith(
      "/permission/ask/reply",
      cwd,
      { reply: "once" },
      expect.any(AbortSignal),
    );
    expect(requestPermission).toHaveBeenCalledTimes(2);
  } finally {
    await handle.close();
  }
});
