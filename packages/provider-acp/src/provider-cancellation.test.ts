import { expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { fixture, input } from "./provider.test-support.js";
import { AcpConnection } from "./connection.js";

it("首发等待 Agent 创建会话时可停止，迟到会话不能发出已取消的消息", async () => {
  const sent = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("codex", sent);
  const opening = Promise.withResolvers<acp.NewSessionResponse>();
  f.created.mockReturnValueOnce(opening.promise);
  const task = await f.provider.startTask();
  const controller = new AbortController();
  const pending = f.provider.startConfiguredTurn(task.id, input, undefined, controller.signal);
  const rejected = expect(pending).rejects.toThrow();
  await vi.waitFor(() => {
    expect(f.created).toHaveBeenCalledOnce();
  });
  controller.abort();
  await rejected;
  expect((await f.provider.readTask(task.id)).turns).toEqual([]);
  opening.resolve({ sessionId: "late-session", configOptions: [] });
  await vi.waitFor(() => {
    expect(f.catalog).toHaveBeenCalledWith("acp.session.background", {
      engine: "codex",
      sessionId: "late-session",
    });
  });
  expect(f.tasks.get(task.id)?.sessionId).toBeNull();
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(sent).toHaveBeenCalledOnce();
  });
});

it("取消超时静默中断目标回合，其他回合仍可完成，稍后恢复原会话", async () => {
  const recycleAbandoned = vi.spyOn(AcpConnection.prototype, "recycleAbandoned");
  const received = vi.fn();
  const waiting = Promise.withResolvers<{ stopReason: "end_turn" | "cancelled" }>();
  const healthy = Promise.withResolvers<{ stopReason: "end_turn" | "cancelled" }>();
  let attempts = 0;
  const f = await fixture("codex", () => {
    if (++attempts === 1) return waiting.promise;
    if (attempts === 2) return healthy.promise;
    return Promise.resolve({ stopReason: "end_turn" });
  });
  f.app.onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    received(params.sessionId);
  });
  f.created
    .mockReturnValueOnce({ sessionId: "native-one", configOptions: [] })
    .mockReturnValueOnce({ sessionId: "native-two", configOptions: [] });
  const first = await f.provider.startTask();
  const second = await f.provider.startTask();
  const turn = await f.provider.startConfiguredTurn(first.id, input);
  const other = await f.provider.startConfiguredTurn(second.id, input);
  try {
    await f.provider.interruptTurn(first.id, turn.id);
    expect(received).toHaveBeenCalledExactlyOnceWith("native-one");
    await vi.waitFor(
      async () => {
        const { turns } = await f.history.read(first.id);
        expect(turns[0]).toMatchObject({ id: turn.id, status: "interrupted", error: null });
      },
      { timeout: 6500 },
    );
    expect(f.provider.hasPendingTurn(second.id)).toBe(true);
    await expect(f.provider.startConfiguredTurn(first.id, input)).rejects.toThrow("取消");
    expect(await f.provider.unsubscribeTask(first.id)).toBe("unsubscribed");
    expect(f.closed).not.toHaveBeenCalled();
    expect(recycleAbandoned).not.toHaveReturnedWith(true);
    expect(attempts).toBe(2);
    healthy.resolve({ stopReason: "end_turn" });
    await vi.waitFor(async () => {
      expect((await f.history.read(second.id)).turns[0]).toMatchObject({
        id: other.id,
        status: "completed",
      });
    });
    // 历史可先于回合清理持久化，等健康回合收尾并回收连接后再验证恢复。
    await vi.waitFor(() => {
      expect(recycleAbandoned).toHaveReturnedWith(true);
    });
    await f.provider.startConfiguredTurn(first.id, input);
    expect(f.resumed).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(attempts).toBe(3);
    });
  } finally {
    waiting.resolve({ stopReason: "cancelled" });
    healthy.resolve({ stopReason: "end_turn" });
  }
}, 10_000);

it("中断准确回合时取消其待审批，保留其他会话审批与两份历史", async () => {
  const permissionCancellation = new AbortController();
  const responses = new Map<string, acp.RequestPermissionResponse>();
  const lateResponses = new Map<string, acp.RequestPermissionResponse>();
  const f = await fixture("codex", async ({ client, params }) => {
    const response = await client
      .request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: params.sessionId,
          toolCall: { toolCallId: `tool-${params.sessionId}`, title: "写入" },
          options: [{ optionId: "once", kind: "allow_once", name: "允许一次" }],
        },
        params.sessionId === "native-one"
          ? { cancellationSignal: permissionCancellation.signal }
          : undefined,
      )
      .catch((error: unknown) => {
        if (permissionCancellation.signal.aborted && params.sessionId === "native-one")
          return { outcome: { outcome: "cancelled" as const } };
        throw error;
      });
    responses.set(params.sessionId, response);
    if (response.outcome.outcome === "cancelled") {
      // 模拟取消已发出、对端仍在收尾时到达的新审批，不能重新阻塞或弹窗。
      const late = await client
        .request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: { toolCallId: `late-${params.sessionId}`, title: "迟到写入" },
            options: [{ optionId: "once", kind: "allow_once", name: "允许一次" }],
          },
          { cancellationSignal: permissionCancellation.signal },
        )
        .catch(() => ({ outcome: { outcome: "cancelled" as const } }));
      lateResponses.set(params.sessionId, late);
    }
    return { stopReason: response.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" };
  });
  f.app.onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    if (params.sessionId === "native-one") permissionCancellation.abort();
  });
  f.created
    .mockReturnValueOnce({ sessionId: "native-one", configOptions: [] })
    .mockReturnValueOnce({ sessionId: "native-two", configOptions: [] });
  const first = await f.provider.startTask();
  const second = await f.provider.startTask();
  const firstTurn = await f.provider.startConfiguredTurn(first.id, input);
  await f.provider.startConfiguredTurn(second.id, input);
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(first.id)).pendingRequests).toHaveLength(1);
  });
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(second.id)).pendingRequests).toHaveLength(1);
  });
  await f.provider.interruptTurn(first.id, "stale-turn");
  expect((await f.provider.readTask(first.id)).pendingRequests).toHaveLength(1);
  await f.provider.interruptTurn(first.id, firstTurn.id);
  await vi.waitFor(() => {
    expect(responses.get("native-one")).toEqual({ outcome: { outcome: "cancelled" } });
  });
  expect(responses.has("native-two")).toBe(false);
  expect((await f.provider.readTask(first.id)).pendingRequests).toEqual([]);
  const pending = (await f.provider.readTask(second.id)).pendingRequests[0];
  if (!pending) throw new Error("其他会话的审批不应消失");
  await f.provider.resolvePendingRequest({
    ...pending,
    type: "tool_approval",
    resolution: { decision: "allow", optionId: "once" },
  });
  await vi.waitFor(async () => {
    expect((await f.history.read(first.id)).turns[0]?.status).toBe("interrupted");
    expect((await f.history.read(second.id)).turns[0]?.status).toBe("completed");
  });
  expect(lateResponses.get("native-one")).toEqual({ outcome: { outcome: "cancelled" } });
  expect(f.tasks.get(first.id)?.sessionId).toBe("native-one");
  expect(f.tasks.get(second.id)?.sessionId).toBe("native-two");
  expect(f.created).toHaveBeenCalledTimes(2);
});

it("旧回合结束与取消通知等待并发时，新回合等待取消写出，续聊审批仍可正常处理", async () => {
  const completed = Promise.withResolvers<{ stopReason: "end_turn" | "cancelled" }>();
  let connection: AcpConnection | undefined;
  let prompts = 0;
  const f = await fixture(
    "claude",
    async ({ client, params }) => {
      if (++prompts === 1) return completed.promise;
      await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "next", title: "继续写入" },
        options: [{ optionId: "once", kind: "allow_once", name: "允许一次" }],
      });
      return { stopReason: "end_turn" };
    },
    (next, _id, options) => {
      connection = next;
      return Promise.resolve(options);
    },
  );
  const task = await f.provider.startTask();
  const turn = await f.provider.startConfiguredTurn(task.id, input);
  if (!connection) throw new Error("没有建立 ACP 连接");
  const entered = Promise.withResolvers<undefined>();
  const send = Promise.withResolvers<undefined>();
  const original = connection.cancel.bind(connection);
  vi.spyOn(connection, "cancel").mockImplementation(async (session) => {
    entered.resolve(undefined);
    await send.promise;
    return original(session);
  });
  const cancelling = f.provider.interruptTurn(task.id, turn.id);
  await entered.promise;
  completed.resolve({ stopReason: "end_turn" });
  await vi.waitFor(async () => {
    expect((await f.history.read(task.id)).turns).toHaveLength(1);
  });
  const submitted = vi.fn();
  const starting = f.provider.startConfiguredTurn(task.id, input).then((next) => {
    submitted();
    return next;
  });
  try {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(submitted).not.toHaveBeenCalled();
  } finally {
    send.resolve(undefined);
  }
  await cancelling;
  const next = await starting;
  const pending = await vi.waitFor(async () => {
    const request = (await f.provider.readTask(task.id)).pendingRequests[0];
    if (!request) throw new Error("等待续聊审批");
    return request;
  });
  expect(pending.turnId).toBe(next.id);
  await f.provider.resolvePendingRequest({
    ...pending,
    type: "tool_approval",
    resolution: { decision: "allow", optionId: "once" },
  });
  await vi.waitFor(async () => {
    expect((await f.history.read(task.id)).turns).toHaveLength(2);
  });
  expect(f.created).toHaveBeenCalledOnce();
});
