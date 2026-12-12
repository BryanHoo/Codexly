import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AgentProviderEvent } from "@codexly/core";
import type { AgentItem, AgentTurn } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { AcpHistory } from "./history.js";
import { AcpEventProjection } from "./event-projection.js";
import { settleAcpTurn } from "./turn-persistence.js";
import { AcpReplay } from "./replay.js";
import { fixture, input } from "./provider.test-support.js";

it("首发标记写入失败时恢复任务空闲，允许原会话重试", async () => {
  const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("codex", prompt, undefined, { persistConfiguration: true });
  const initialization = f.provider.initialization;
  if (!initialization) throw new Error("缺少初始化记录");
  vi.spyOn(initialization, "markFirstPrompt").mockRejectedValueOnce(new Error("首发标记写入失败"));
  const task = await f.provider.startTask();

  await expect(f.provider.startConfiguredTurn(task.id, input)).rejects.toThrow("首发标记写入失败");
  expect(f.tasks.get(task.id)).toMatchObject({ sessionId: "native", status: "idle" });
  expect(prompt).not.toHaveBeenCalled();

  const completed = Promise.withResolvers<AgentTurn>();
  f.provider.subscribeEvents((event) => {
    if (event.type === "turn.completed") completed.resolve(event.payload.turn);
  });
  await f.provider.startConfiguredTurn(task.id, input);
  await expect(completed.promise).resolves.toMatchObject({ status: "completed" });
  expect(f.created).toHaveBeenCalledOnce();
});

it("聊天媒体在实时更新中仅发送引用，重启及冷回放后可读取原始字节", async () => {
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lVUAAAAASUVORK5CYII=";
  const audio = Buffer.from("RIFF-audio-fixture").toString("base64");
  const blob = Buffer.from([0, 4, 8, 255]).toString("base64");
  const blocks: acp.ContentBlock[] = [
    { type: "text", text: "正文前" },
    { type: "image", mimeType: "image/png", data: image },
    { type: "audio", mimeType: "audio/wav", data: audio },
    { type: "resource", resource: { uri: "file:///private/report.bin", blob } },
    { type: "text", text: "正文后" },
  ];
  const updates = blocks.map((content) => ({
    sessionUpdate: "agent_message_chunk" as const,
    messageId: "rich-answer",
    content,
  }));
  const f = await fixture("codex", async ({ client, params }) => {
    for (const update of updates)
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update,
      });
    return { stopReason: "end_turn" as const };
  });
  const task = await f.provider.startTask();
  const completed = Promise.withResolvers<AgentTurn>();
  const events: AgentProviderEvent[] = [];
  f.provider.subscribeEvents((event) => {
    events.push(event);
    if (event.type === "turn.completed") completed.resolve(event.payload.turn);
  });
  const reply = (turn: AgentTurn | undefined) =>
    turn?.items.find(
      (item): item is Extract<AgentItem, { type: "message" }> =>
        item.type === "message" && item.role === "assistant",
    );
  await f.provider.startConfiguredTurn(task.id, input);
  const live = reply(await completed.promise);
  expect(live?.text).toBe("正文前正文后");
  expect(live?.attachments?.map(({ kind }) => kind)).toEqual(["image", "file", "file"]);
  const attachmentIds = live?.attachments?.map(({ id }) => id) ?? [];
  expect(
    events.some(
      (event) =>
        event.type === "item.started" &&
        event.payload.item.type === "message" &&
        event.payload.item.attachments?.length === 3,
    ),
  ).toBe(true);
  for (const encoded of [image, audio, blob]) expect(JSON.stringify(events)).not.toContain(encoded);

  const reopened = new AcpHistory(f.history.directory);
  expect(reply((await reopened.read(task.id)).turns[0])).toEqual(live);
  const assertReadable = async (id: string, ids: string[]) => {
    const storage = new AcpHistory(f.history.directory).cache.content(id);
    expect(
      await Promise.all(
        ids.map(async (attachmentId) => {
          const found = await storage.read(id, attachmentId);
          return found && Buffer.from(found.content).toString("base64");
        }),
      ),
    ).toEqual([image, audio, blob]);
  };
  await assertReadable(task.id, attachmentIds);
  const [first] = attachmentIds;
  if (!first) throw new Error("缺少图片引用");
  expect(await f.provider.readTaskAttachment(task.id, first)).toMatchObject({
    kind: "image",
  });

  const cold = await f.provider.startTask();
  const replay = new AcpReplay(reopened, cold.id);
  for (const update of updates) await replay.update(update);
  await replay.complete();
  const replayed = reply((await reopened.read(cold.id)).turns[0]);
  expect(replayed?.text).toBe(live?.text);
  await assertReadable(cold.id, replayed?.attachments?.map(({ id }) => id) ?? []);

  const legacy = await f.provider.startTask();
  const old: AgentTurn = {
    id: "legacy-turn",
    status: "completed",
    startedAt: null,
    completedAt: null,
    error: null,
    items: [
      {
        id: "legacy-answer",
        type: "message",
        role: "assistant",
        text: "正文前[图片][音频][资源]正文后",
      },
    ],
  };
  await reopened.append(legacy.id, old);
  const recovering = new AcpReplay(reopened, legacy.id);
  for (const update of updates) await recovering.update(update);
  await recovering.complete();
  const [recovered] = (await reopened.read(legacy.id)).turns;
  expect(recovered?.id).toBe(old.id);
  expect(reply(recovered)?.text).toBe(live?.text);
  await assertReadable(legacy.id, reply(recovered)?.attachments?.map(({ id }) => id) ?? []);
});

it.each(["end_turn", "refusal", "max_tokens", "max_turn_requests", "cancelled"] as const)(
  "停止原因 %s 在完成事件和重新读取历史后保持一致",
  async (stopReason) => {
    const f = await fixture("codex", () => Promise.resolve({ stopReason }));
    const completed = Promise.withResolvers<AgentTurn>();
    f.provider.subscribeEvents((event) => {
      if (event.type !== "turn.completed") return;
      completed.resolve(event.payload.turn);
    });
    const task = await f.provider.startTask();
    await f.provider.startConfiguredTurn(task.id, input);
    expect((await completed.promise).stopReason).toBe(stopReason);
    const reopened = new AcpHistory(f.history.directory);
    expect((await reopened.read(task.id)).turns[0]?.stopReason).toBe(stopReason);
  },
);

it("超长回答和工具输出保存为受控附件，刷新后仍可读且可以继续发送", async () => {
  const answer = "回答😀".repeat(240_000);
  const output = "输出".repeat(410_000);
  const handler = vi.fn(async ({ params, client }: acp.AgentRequestContext<acp.PromptRequest>) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "log",
        title: "运行",
        status: "completed",
        rawOutput: output,
      },
    });
    for (let offset = 0; offset < answer.length; offset += 32_000) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "test-message",
          content: { type: "text", text: answer.slice(offset, offset + 32_000) },
        },
      });
    }
    return { stopReason: "end_turn" as const };
  });
  const f = await fixture("codex", handler);
  const events: AgentProviderEvent[] = [];
  f.provider.subscribeEvents((event) => {
    events.push(event);
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  const reopened = new AcpHistory(f.history.directory);
  await expect.poll(() => reopened.hasTurns(task.id), { timeout: 4_000 }).toBe(true);
  const saved = (await reopened.read(task.id)).turns[0];
  const reply = saved?.items.find((item) => item.type === "message" && item.role === "assistant");
  const tool = saved?.items.find((item) => item.type === "tool");
  expect(reply?.type).toBe("message");
  expect(tool?.type).toBe("tool");
  if (reply?.type !== "message" || tool?.type !== "tool") throw new Error("缺少历史条目");
  const read = async (id: string) => {
    const attachment = await f.provider.readTaskAttachment(task.id, id);
    if (!attachment) throw new Error("附件不可读");
    return Buffer.from(attachment.content).toString("utf8");
  };
  const restored = await Promise.all((reply.attachments ?? []).map((file) => read(file.id)));
  expect(reply.text + restored.join("")).toBe(answer);
  const logs = await Promise.all((tool.outputAttachments ?? []).map((file) => read(file.id)));
  expect(logs.join("")).toBe(output);
  expect(events.some((event) => event.type === "task.notice")).toBe(false);
  // v1 没有接受回执，按完整内容指纹保留本地回合与附件身份。
  const entries = reopened.entries(task.id);
  const entry = await entries.next();
  await entries.return(undefined);
  const userMessageId = (entry.done ? undefined : entry.value.acpMessageId) ?? "replayed-user";
  const replay = new AcpReplay(reopened, task.id);
  await replay.update({
    sessionUpdate: "user_message_chunk",
    messageId: userMessageId,
    content: { type: "text", text: input.text },
  });
  await replay.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "native-tool",
    title: "运行",
    status: "completed",
    rawOutput: output,
  });
  await replay.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "test-message",
    content: { type: "text", text: answer },
  });
  await replay.complete();
  expect((await reopened.read(task.id)).turns).toEqual([saved]);
  await expect(f.provider.startConfiguredTurn(task.id, input)).resolves.toMatchObject({
    status: "running",
  });
});

it("错误详情本身超过行预算时保留完整记录并释放运行态", async () => {
  const f = await fixture("codex");
  const projection = new AcpEventProjection("task", "turn", () => undefined, true);
  const final = projection.fail("错误详情".repeat(180_000));
  const active = new Map([["task", projection]]);
  const idle = vi.fn(() => Promise.resolve());
  await settleAcpTurn(f.history, projection, final, [], false, idle, new Map(), active);
  expect(active.has("task")).toBe(false);
  expect(idle).toHaveBeenCalledOnce();
  const stored = (await f.history.read("task")).turns[0];
  expect(stored).toMatchObject({ id: "turn", status: "failed" });
  const item = stored?.items.at(-1);
  if (item?.type !== "message") throw new Error("缺少完整记录");
  let json = "";
  for (const file of item.attachments ?? []) {
    const part = await f.history.cache.content("task").read("task", file.id);
    if (!part) throw new Error("无法读取回合附件");
    json += Buffer.from(part.content).toString("utf8");
  }
  expect(JSON.parse(json)).toEqual(final);
});

it("磁盘空间不足时不宣告已保存，空间恢复后续发只补写同一个回合", async () => {
  const handler = vi.fn(async ({ client, params }: acp.AgentRequestContext<acp.PromptRequest>) => {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "test-message",
        content: { type: "text", text: "回答可复制" },
      },
    });
    return { stopReason: "end_turn" as const };
  });
  const f = await fixture("codex", handler);
  const append = vi
    .spyOn(f.history, "append")
    .mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
  const failed = Promise.withResolvers<string>();
  const completed: string[] = [];
  f.provider.subscribeEvents((event) => {
    if (event.type === "provider.error") failed.resolve(event.payload.message);
    if (event.type === "turn.completed") completed.push(event.turnId);
  });
  const task = await f.provider.startTask();
  const first = await f.provider.startConfiguredTurn(task.id, input);
  expect(await failed.promise).toContain("存储空间不足");
  expect(completed).toEqual([]);
  expect(append).toHaveBeenCalledOnce();
  const snapshot = await f.provider.readTask(task.id);
  expect(snapshot.status).toBe("failed");
  expect(snapshot.turns[0]?.id).toBe(first.id);
  expect(
    snapshot.turns[0]?.items.some((item) => item.type === "message" && item.text === "回答可复制"),
  ).toBe(true);
  const next = await f.provider.startConfiguredTurn(task.id, input);
  await expect.poll(() => completed).toEqual([first.id, next.id]);
  expect(append.mock.calls.map((call) => call[1].id)).toEqual([first.id, first.id, next.id]);
  expect(handler).toHaveBeenCalledTimes(2);
});

it("暂时性写入失败只重试同一历史回合，完成事件晚于成功落盘", async () => {
  const handler = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("codex", handler);
  const append = vi
    .spyOn(f.history, "append")
    .mockRejectedValueOnce(Object.assign(new Error("暂时占用"), { code: "EAGAIN" }));
  const completed = Promise.withResolvers<boolean>();
  const notices = vi.fn();
  f.provider.subscribeEvents((event) => {
    if (event.type === "task.notice") notices(event);
    if (event.type === "turn.completed") completed.resolve(append.mock.calls.length === 2);
  });
  const task = await f.provider.startTask();
  const turn = await f.provider.startConfiguredTurn(task.id, input);
  expect(await completed.promise).toBe(true);
  expect(append.mock.calls.map((call) => call[1].id)).toEqual([turn.id, turn.id]);
  expect((await f.history.read(task.id)).turns.map((entry) => entry.id)).toEqual([turn.id]);
  expect(handler).toHaveBeenCalledOnce();
  expect(notices).not.toHaveBeenCalled();
});
