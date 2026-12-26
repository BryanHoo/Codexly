import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AgentTurnOptions } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { fixture, input } from "./provider.test-support.js";

it.each([true, false, "revoked", "unknown"] as const)(
  "仅回退已确认的末轮，不重复发起或误删前一轮（确认：%s）",
  async (rewound) => {
    let seq = 0;
    const f = await fixture(
      "codex",
      async ({ client, params }) => {
        const messageId = String(++seq);
        if (seq === 2 && rewound === "revoked")
          await client.notify(acp.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "cursor_update",
              cursorId: "after-1",
              capabilities: { fork: {} },
            },
          });
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId,
            content: { type: "text", text: "回答" + messageId },
          },
        });
        const capabilities = { fork: {}, rewind: {} };
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "cursor_update",
            cursorId: "after-" + messageId,
            anchor: { type: "agent_message", messageId, position: "after" },
            capabilities,
          },
        });
        return { stopReason: "end_turn" };
      },
      undefined,
      { rewind: true },
    );
    // 新版适配器的 v1 连接只协商 AIR。不要先发仅在 v2 提供的标准请求。
    const draft = vi.fn(() => {
      throw acp.RequestError.methodNotFound("session/rewind");
    });
    f.app.onRequest("session/rewind", (value) => value, draft);
    const request = vi.fn((params: unknown) => ({ rewound, params }));
    f.app.onRequest(
      "_session/rewind",
      (value) => value,
      ({ params }) => request(params),
    );
    const { id } = await f.provider.startTask();
    const send = async () => {
      const turn = await f.provider.startTurn(id, input, {} as AgentTurnOptions);
      await vi.waitFor(async () => {
        expect((await f.provider.readTask(id)).status).toBe("idle");
      });
      return turn.id;
    };
    const first = await send();
    const last = await send();
    await expect(f.provider.rewindLastTurn(id, first)).rejects.toThrow("最后一轮");
    expect(request).not.toHaveBeenCalled();
    const result = f.provider.rewindLastTurn(id, last);
    if (rewound === "revoked") {
      await expect(result).rejects.toThrow("游标");
      expect(request).not.toHaveBeenCalled();
      expect((await f.history.read(id)).turns).toHaveLength(2);
      return;
    }
    if (rewound === true) {
      await result;
      await expect(f.provider.rewindLastTurn(id, last)).rejects.toThrow();
    } else await expect(result).rejects.toThrow("拒绝");
    expect(request).toHaveBeenCalledExactlyOnceWith({ sessionId: "native", cursorId: "after-1" });
    expect(draft).not.toHaveBeenCalled();
    expect((await f.history.read(id)).turns.map((t) => t.id)).toEqual(
      rewound === true ? [first] : [first, last],
    );
    expect(await f.history.needsReplay(id)).toBe(rewound === "unknown");
  },
);

it.each(["confirmed", "missing", "wrong", "revoked", "rejected"] as const)(
  "ACP 会话回退按原生用户消息定位并核对更新（%s）",
  async (result) => {
    let sequence = 0;
    const f = await fixture("acp-custom", async ({ client, params: { sessionId } }) => {
      const messageId = String(++sequence);
      const notify = (update: acp.SessionUpdate) =>
        client.notify(acp.methods.client.session.update, { sessionId, update });
      await notify({
        sessionUpdate: "user_message_chunk",
        messageId,
        content: { type: "text", text: "不应展示的回显" },
      });
      if (sequence === 2) {
        await client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "cursor_update",
            cursorId: "before-2",
            anchor: { type: "user_message", messageId, position: "before" },
            capabilities: { rewind: {} },
          },
        });
        await notify({
          sessionUpdate: "cursor_update",
          cursorId: "before-2",
          ...(result === "revoked" && { capabilities: null }),
        });
      }
      return { stopReason: "end_turn" };
    });
    const legacy = vi.fn(() => ({ rewound: true }));
    f.app.onRequest("_session/rewind", (value) => value, legacy);
    const request = vi.fn(
      async ({
        client,
        params,
      }: acp.AgentRequestContext<{ sessionId: string; cursorId: string }>) => {
        expect(params).toEqual({ sessionId: "native", cursorId: "before-2" });
        if (result === "rejected") throw acp.RequestError.invalidParams();
        if (result === "missing") {
          // 同一游标的普通更新即便携带同名元数据，也不构成删除历史所需的确认。
          await client.notify(acp.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "cursor_update",
              cursorId: params.cursorId,
              _meta: { "codexly.dev/rewind": "confirmed" },
            },
          });
        } else
          await client.notify(acp.methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "session_rewound",
              cursorId: result === "wrong" ? "another" : params.cursorId,
            },
          });
        return {};
      },
    );
    f.app.onRequest(
      "session/rewind",
      (value) => value as { sessionId: string; cursorId: string },
      request,
    );
    const { id } = await f.provider.startTask();
    const send = async () => {
      const turn = await f.provider.startTurn(id, input, {} as AgentTurnOptions);
      await vi.waitFor(async () => {
        expect((await f.provider.readTask(id)).status).toBe("idle");
      });
      return turn.id;
    };
    const first = await send();
    const last = await send();
    const rewind = f.provider.rewindLastTurn(id, last);
    if (result === "confirmed") await rewind;
    else await expect(rewind).rejects.toThrow();
    expect(legacy).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(result === "revoked" ? 0 : 1);
    const { turns } = await f.history.read(id);
    expect(turns.map((turn) => turn.id)).toEqual(result === "confirmed" ? [first] : [first, last]);
    expect(JSON.stringify(turns)).not.toContain("不应展示的回显");
    expect(await f.history.needsReplay(id)).toBe(result === "wrong" || result === "missing");
  },
);

it("Agent 主动回退后从原会话恢复当前历史", async () => {
  const f = await fixture("claude", async ({ client, params: { sessionId } }) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: "session_rewound", cursorId: "command" },
    });
    return { stopReason: "cancelled" };
  });
  const { id } = await f.provider.startTask();
  await f.provider.startTurn(id, input, {} as AgentTurnOptions);
  await vi.waitFor(async () => {
    const { turns } = await f.provider.readTask(id);
    expect(JSON.stringify(turns)).toContain("旧回答");
    expect(turns).toHaveLength(1);
  });
  expect(f.loaded).toHaveBeenCalledOnce();
  expect(await f.history.needsReplay(id)).toBe(false);
});
