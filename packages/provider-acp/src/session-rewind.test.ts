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
    expect((await f.history.read(id)).turns.map((t) => t.id)).toEqual(
      rewound === true ? [first] : [first, last],
    );
    expect(await f.history.needsReplay(id)).toBe(rewound === "unknown");
  },
);
