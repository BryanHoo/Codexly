import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AgentTurnOptions } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { fixture, input } from "./provider.test-support.js";

it("拒绝从用户消息分支，已完成回复可复制并保留首轮上下文", async () => {
  const prompts: acp.PromptRequest[] = [];
  const f = await fixture("claude", async ({ params, client }) => {
    prompts.push(params);
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "来源回答" } },
    });
    return { stopReason: "end_turn" };
  });
  f.created
    .mockReturnValueOnce({ sessionId: "source" })
    .mockReturnValueOnce({ sessionId: "branch" });
  const source = await f.provider.startTask();
  await f.provider.renameTask(source.id, "来源");
  const turn = await f.provider.startTurn(
    source.id,
    { ...input, text: "来源问题" },
    {} as AgentTurnOptions,
  );
  const settled = await vi.waitFor(async () => {
    const snapshot = await f.provider.readTask(source.id);
    expect(snapshot.status).toBe("idle");
    return snapshot.turns[0];
  });
  const user = turn.items[0];
  const reply = settled?.items.find((item) => item.type === "message" && item.role === "assistant");
  if (!user || !reply) throw new Error("缺少聊天消息");
  await expect(f.provider.forkTask(source.id, turn.id, user.id)).rejects.toThrow(
    "仅可从已完成的 Agent 回复创建任务分支",
  );
  const fork = await f.provider.forkTask(source.id, turn.id, reply.id, "retry-key");
  expect(fork).toMatchObject({ title: "来源 的复制", engine: "claude" });
  expect(fork.id).not.toBe(source.id);
  expect(await f.provider.forkTask(source.id, turn.id, reply.id, "retry-key")).toEqual(fork);
  const snapshot = await f.provider.readTask(fork.id);
  expect(snapshot.turns[0]?.items.map(({ id }) => id)).toEqual([user.id, reply.id]);
  await f.provider.startTurn(fork.id, { ...input, text: "继续" }, {} as AgentTurnOptions);
  await vi.waitFor(() => {
    expect(prompts).toHaveLength(2);
  });
  expect(prompts[1]?.sessionId).toBe("branch");
  expect(JSON.stringify(prompts[1]?.prompt)).toContain("来源问题");
  expect(JSON.stringify(prompts[1]?.prompt)).toContain("来源回答");
});

it("原生游标从历史回复分支，下一轮直接发送到新会话", async () => {
  const sessions: string[] = [];
  const f = await fixture(
    "claude",
    async ({ params, client }) => {
      sessions.push(params.sessionId);
      const seq = String(sessions.length);
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: `reply-${seq}`,
          content: { type: "text", text: `回答 ${seq}` },
        },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "cursor_update",
          cursorId: `after-${seq}`,
          anchor: { type: "agent_message", messageId: `reply-${seq}`, position: "after" },
          capabilities: { fork: {} },
        },
      });
      return { stopReason: "end_turn" };
    },
    undefined,
    {
      capabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {}, close: {} } },
    },
  );
  const nativeFork = vi.fn((_context: acp.AgentRequestContext<acp.ForkSessionRequest>) => ({
    sessionId: "native-fork",
  }));
  f.app.onRequest(acp.methods.agent.session.fork, nativeFork);
  const source = await f.provider.startTask();
  const first = await f.provider.startTurn(source.id, input, {} as AgentTurnOptions);
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(source.id)).status).toBe("idle");
  });
  await f.provider.startTurn(source.id, input, {} as AgentTurnOptions);
  const fork = await vi.waitFor(async () => {
    expect((await f.provider.readTask(source.id)).status).toBe("idle");
    return f.provider.forkTask(source.id, first.id, "acp:message:assistant:reply-1");
  });
  expect(nativeFork.mock.calls[0]?.[0].params).toMatchObject({
    sessionId: "native",
    cursorId: "after-1",
  });
  expect((await f.provider.readTask(fork.id)).turns).toHaveLength(1);
  await f.provider.startTurn(fork.id, input, {} as AgentTurnOptions);
  await vi.waitFor(() => {
    expect(sessions).toEqual(["native", "native", "native-fork"]);
  });
  expect(f.created).toHaveBeenCalledTimes(1);
  expect(f.loaded.mock.calls.map(([{ params }]) => params.sessionId)).toEqual(["native-fork"]);
});

it("拒绝从中断的 Agent 回复创建任务分支", async () => {
  const f = await fixture("claude", async ({ params, client }) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "partial",
        content: { type: "text", text: "部分回答" },
      },
    });
    return { stopReason: "cancelled" };
  });
  const source = await f.provider.startTask();
  const turn = await f.provider.startTurn(source.id, input, {} as AgentTurnOptions);
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(source.id)).turns[0]?.status).toBe("interrupted");
  });
  await expect(
    f.provider.forkTask(source.id, turn.id, "acp:message:assistant:partial"),
  ).rejects.toThrow("仅可从已完成的 Agent 回复创建任务分支");
  await expect(f.provider.forkTask(source.id)).rejects.toThrow(
    "仅可从已完成的 Agent 回复创建任务分支",
  );
});

it.each(["codex", "claude"] as const)(
  "%s 重启后按下一轮前游标分支，并从原生分支刷新快照",
  async (engine) => {
    const reply = async (seq: string, send: (update: acp.SessionUpdate) => Promise<void>) => {
      if (seq === "1")
        await send({
          sessionUpdate: "agent_message_chunk",
          messageId: "progress",
          content: { type: "text", text: "处理中" },
        });
      await send({
        sessionUpdate: "agent_message_chunk",
        messageId: "reply-" + seq,
        content: { type: "text", text: "ACP 回答" },
      });
    };
    let round = 0;
    const f = await fixture(
      engine,
      async ({ client, params: { sessionId } }) => {
        await reply(String(++round), (update) =>
          client.notify(acp.methods.client.session.update, { sessionId, update }),
        );
        return { stopReason: "end_turn" };
      },
      undefined,
      {
        capabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {}, resume: {}, close: {} },
        },
      },
    );
    const source = await f.provider.startTask();
    for (const seq of ["1", "2"]) {
      await f.provider.startTurn(
        source.id,
        { ...input, text: "问题" + seq },
        {} as AgentTurnOptions,
      );
      await vi.waitFor(async () => {
        expect((await f.provider.readTask(source.id)).status).toBe("idle");
      });
    }
    const { turns } = await f.provider.readTask(source.id);
    // 旧格式只有裸回合，首次回放需要同时补齐原生用户消息 ID 与指纹。
    if (engine === "claude") await f.history.replace(source.id, turns);
    const first = turns[0];
    if (!first) throw new Error("缺少第一轮");
    const provider = await f.restart();
    f.loaded.mockImplementation(async ({ params: { sessionId }, client }) => {
      const send = (update: acp.SessionUpdate) =>
        client.notify(acp.methods.client.session.update, { sessionId, update });
      for (const seq of sessionId === "native" ? ["1", "2"] : ["1"]) {
        await send({
          sessionUpdate: "user_message_chunk",
          messageId: "user-" + seq,
          content: { type: "text", text: "问题" + seq },
        });
        if (seq === "2")
          await send({
            sessionUpdate: "cursor_update",
            cursorId: "before-2",
            anchor: { type: "user_message", messageId: "user-2", position: "before" },
            capabilities: { fork: {} },
          });
        if (sessionId === "native") await reply(seq, send);
        else
          await send({
            sessionUpdate: "agent_message_chunk",
            messageId: "fork-reply",
            content: { type: "text", text: "分支原生回答" },
          });
      }
      return {};
    });
    f.app.onRequest(acp.methods.agent.session.fork, ({ params }) => {
      expect(params.cursorId).toBe("before-2");
      return { sessionId: "forked" };
    });
    const fork = await provider.forkTask(source.id, first.id, first.items.at(-1)?.id);
    expect(f.tasks.get(fork.id)?.sessionId).toBe("forked");
    expect(await f.history.forkPrefix(fork.id)).toBe(0);
    expect((await provider.readTask(fork.id)).turns.map((t) => t.items.at(-1))).toMatchObject([
      { text: "分支原生回答" },
    ]);
    expect((await provider.readTask(source.id)).turns).toHaveLength(2);
    expect(await f.history.needsReplay(fork.id)).toBe(false);
    if (engine === "codex") {
      // 第一轮内的进度消息后面还有最终回复，不能借下一轮的 before 游标把后续内容带过去。
      await expect(
        provider.forkTask(source.id, first.id, "acp:message:assistant:progress"),
      ).rejects.toThrow("原生分支");
      expect(f.tasks.size).toBe(2);
    }
  },
);

it("Codex 拒绝原生分支时不发布接续任务", async () => {
  const f = await fixture("codex", undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
  });
  f.app.onRequest(acp.methods.agent.session.fork, () => {
    throw acp.RequestError.invalidParams(undefined, "拒绝分支");
  });
  const source = await f.provider.startTask();
  await f.provider.startTurn(source.id, input, {} as AgentTurnOptions);
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(source.id)).status).toBe("idle");
  });
  await expect(f.provider.forkTask(source.id)).rejects.toThrow();
  expect(f.tasks.size).toBe(1);
});

it("仅支持整会话的 Agent 在分支首次直接发送前回放，失败不丢快照，重试不注入接续", async () => {
  const prompts: acp.PromptRequest[] = [];
  const f = await fixture(
    "acp-codefree-o",
    async ({ params, client }) => {
      prompts.push(params);
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已完成" } },
      });
      return { stopReason: "end_turn" };
    },
    undefined,
    { capabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } } },
  );
  f.app.onRequest(acp.methods.agent.session.fork, ({ params }) => {
    expect(params.cursorId).toBeUndefined();
    return { sessionId: "native-copy" };
  });
  const source = await f.provider.startTask();
  await f.provider.startTurn(source.id, input, {} as AgentTurnOptions);
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(source.id)).status).toBe("idle");
  });
  const fork = await f.provider.forkTask(source.id);
  f.loaded.mockRejectedValueOnce(new Error("回放失败"));
  const send = () =>
    f.provider.startTurn(fork.id, { ...input, text: "继续" }, {} as AgentTurnOptions);
  await expect(send()).rejects.toThrow();
  expect(prompts).toHaveLength(1);
  expect((await f.history.read(fork.id)).turns[0]?.items.at(-1)).toMatchObject({ text: "已完成" });
  await send();
  await vi.waitFor(async () => {
    expect((await f.provider.readTask(fork.id)).turns).toHaveLength(2);
  });
  expect(prompts[1]).toMatchObject({
    sessionId: "native-copy",
    prompt: [{ type: "text", text: "继续" }],
  });
  expect((await f.history.read(fork.id)).turns[0]?.items.at(-1)).toMatchObject({ text: "旧回答" });
});
