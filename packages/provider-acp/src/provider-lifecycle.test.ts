import { validateTaskContinuation } from "./task-continuation.js";
import { expect, it, vi } from "vitest";
import { readFile, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentCapabilities } from "@agentclientprotocol/sdk/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { readTaskWithCheckpoint, type AgentProviderEventListener } from "@codexly/core";
import { fixture, input } from "./provider.test-support.js";

const engine = "acp-test";

it.each(["旧工具详情", "未完整的历史", "工具详情回放失败"] as const)(
  "CodeFree 切回有缓存的任务时先返回正文（%s）",
  async (kind) => {
    const f = await fixture("acp-codefree-o");
    const task = await f.provider.startTask();
    const row = f.tasks.get(task.id);
    if (!row) throw new Error("测试任务缺失");
    f.tasks.set(task.id, { ...row, title: "CodeFree 历史", sessionId: "native" });
    await f.history.append(
      task.id,
      {
        id: "cached",
        status: "completed",
        startedAt: null,
        completedAt: null,
        error: null,
        items: [
          { id: "answer", type: "message", role: "assistant", text: "已保存的聊天正文" },
          { id: "acp:tool:legacy", type: "tool", name: "Tool", status: "completed" },
        ],
      },
      undefined,
      undefined,
      kind === "未完整的历史",
    );
    const replay = Promise.withResolvers<Record<string, never>>();
    const entered = Promise.withResolvers<"replay">();
    f.loaded.mockImplementationOnce(async ({ params, client }) => {
      entered.resolve("replay");
      await replay.promise;
      if (kind === "工具详情回放失败") throw new Error("原生工具回放暂不可用");
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "旧问题" } },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "legacy",
          title: "读取文件",
          status: "completed",
        },
      });
      return {};
    });
    // Windows 上回放和历史落盘可能超过默认轮询时限，直接等待后台恢复通知。
    const updated = Promise.withResolvers<undefined>();
    const writes: unknown[] = [];
    const unsubscribe = f.provider.subscribeEvents((event) => {
      if (event.type !== "acp.write_access.updated") return;
      writes.push(event.payload);
      updated.resolve(undefined);
    });
    const first = readTaskWithCheckpoint(
      f.provider,
      task.id,
      { checkWriteAccess: "background", summary: true },
      () => 1,
    );
    try {
      const snapshot = await Promise.race([first, entered.promise]);
      expect(snapshot).toMatchObject({
        snapshot: {
          writeAccess: "checking",
          turns: [{ id: "cached", items: [{ text: "已保存的聊天正文" }, { name: "Tool" }] }],
        },
        checkpoint: 1,
      });
      await entered.promise;
      replay.resolve({});
      const repaired = kind !== "工具详情回放失败";
      await updated.promise;
      expect(writes).toEqual([
        repaired ? { access: "writable", historyChanged: true } : { access: "writable" },
      ]);
      expect((await f.history.read(task.id)).turns[0]?.items).toContainEqual(
        expect.objectContaining({ id: "acp:tool:legacy", name: repaired ? "读取文件" : "Tool" }),
      );
      expect(f.resumed).toHaveBeenCalledTimes(repaired ? 0 : 1);
    } finally {
      replay.resolve({});
      await first.catch(() => undefined);
      unsubscribe();
    }
  },
);

it("CodeFree 首发配置失败后，切回空会话仍能读取历史并使用原会话重试", async () => {
  const initialize = vi.fn().mockRejectedValue(new Error("ACP 模型已下架"));
  const f = await fixture("acp-codefree-o", undefined, initialize, {
    persistConfiguration: true,
  });
  const task = await f.provider.startTask();
  await expect(f.provider.startConfiguredTurn(task.id, input)).rejects.toThrow("ACP 模型已下架");
  expect(f.tasks.get(task.id)).toMatchObject({ sessionId: "native", status: "idle" });

  await expect(f.provider.readTask(task.id)).resolves.toMatchObject({ turns: [] });
  f.loaded.mockResolvedValueOnce({});
  const provider = await f.restart();
  await expect(provider.readTask(task.id)).resolves.toMatchObject({ turns: [] });
  expect(initialize).toHaveBeenCalledOnce();

  initialize.mockResolvedValue([]);
  await provider.startConfiguredTurn(task.id, input);
  await expect.poll(() => provider.hasPendingTurn(task.id)).toBe(false);
  expect(f.created).toHaveBeenCalledOnce();
  expect(f.tasks.get(task.id)?.sessionId).toBe("native");
  expect((await provider.readTask(task.id)).turns).toMatchObject([{ status: "completed" }]);
});

it("CodeFree 历史读取被取消后仍可归档和删除", async () => {
  const f = await fixture("acp-codefree-o");
  const task = await f.provider.startTask();
  const row = f.tasks.get(task.id);
  if (!row) throw new Error("测试任务缺失");
  f.tasks.set(task.id, { ...row, sessionId: "native" });
  const history = Promise.withResolvers<Record<string, never>>();
  f.loaded.mockReturnValueOnce(history.promise);
  const controller = new AbortController();
  const read = f.provider.readTask(task.id, { signal: controller.signal });
  const observed = expect(read).rejects.toThrow();
  try {
    await expect.poll(() => f.loaded.mock.calls.length).toBe(1);
    const archive = f.provider.archiveTask(task.id);
    controller.abort();
    await observed;
    await archive;
    expect(f.tasks.get(task.id)?.archived).toBe(true);
    await f.provider.deleteTask(task.id);
    expect(f.tasks.has(task.id)).toBe(false);
    expect(f.loaded).toHaveBeenCalledOnce();
  } finally {
    history.resolve({});
  }
}, 2_000);

it.each([
  ["acp-codefree-o", "1.11.2", "1.12.0"],
  ["acp-antigravity-acp", "1.5.24", "1.5.25"],
] as const)("已打开的 %s 任务升级后使用新连接续聊原会话", async (engine, version, upgraded) => {
  const management: { agentInfo: { name: string; version: string } } = {
    agentInfo: { name: engine, version },
  };
  const f = await fixture(engine, undefined, undefined, management);
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  f.provider.readRuntimeVersion = () => Promise.resolve(upgraded);
  management.agentInfo = { name: engine, version: upgraded };
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  expect(f.connected).toHaveBeenCalledTimes(2);
  expect(f.created).toHaveBeenCalledOnce();
  expect(f.resumed.mock.calls[0]?.[0].params.sessionId).toBe("native");
});

it.each(["reopen", "restart"] as const)("历史任务 %s 后保留审核和快速模式选择", async (action) => {
  const f = await fixture(engine, undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
    persistConfiguration: true,
  });
  const options = [
    { id: "approval", name: "审核", type: "boolean" as const, currentValue: true },
    { id: "fast", name: "快速模式", type: "boolean" as const, currentValue: false },
  ];
  f.created.mockReturnValue({ sessionId: "native", configOptions: options });
  let current = structuredClone(options);
  const set = vi.fn(({ params }: acp.AgentRequestContext<acp.SetSessionConfigOptionRequest>) => {
    current = current.map((option) =>
      option.id === params.configId ? { ...option, currentValue: params.value as boolean } : option,
    );
    return { configOptions: current };
  });
  f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
  f.resumed.mockImplementation(() => {
    current = structuredClone(options);
    return { configOptions: current };
  });
  const task = await f.provider.startTask();
  await f.provider.setSessionConfiguration(task.id, "approval", false);
  await f.provider.setSessionConfiguration(task.id, "fast", true);
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  await f.provider.unsubscribeTask(task.id);
  const provider = action === "restart" ? await f.restart() : f.provider;
  const state = await provider.readSessionState(task.id);
  expect(f.resumed).toHaveBeenCalledOnce();
  expect(state.configOptions.map((option) => option.currentValue)).toEqual([false, true]);
});

it.each([{}])("普通退订保留不可恢复的会话（能力：%j）", async (capabilities) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = await fixture(engine, undefined, undefined, { capabilities });
    const task = await f.provider.startTask();
    await f.provider.readSessionState(task.id);
    expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
    await vi.advanceTimersByTimeAsync(30_000);
    await f.provider.readSessionState(task.id);
    expect(f.connected).toHaveBeenCalledOnce();
    expect(f.closed).not.toHaveBeenCalled();
    expect(f.created).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["文件截断", "指针损坏"])("任务打开时从暖连接恢复当前历史：%s", async (damage) => {
  const f = await fixture(engine, undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  const root = (await readdir(f.history.directory)).find((name) => /^[a-f0-9]{64}$/.test(name));
  if (!root) throw new Error("缺少历史目录");
  const path = join(f.history.directory, root);
  const generation = (await readdir(path)).find((name) => name.endsWith(".jsonl"));
  if (!generation) throw new Error("缺少历史文件");
  if (damage === "文件截断") await truncate(join(path, generation), 1);
  else await writeFile(join(path, "current"), "{");

  const snapshot = await f.provider.readTask(task.id);
  expect(snapshot.turns[0]?.items).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: "旧回答" })]),
  );
  expect(f.loaded).toHaveBeenCalledOnce();
  expect(f.resumed).not.toHaveBeenCalled();
  expect(await f.history.hasCompleteHistory(task.id)).toBe(true);
});

it("本地已有完整历史时用 resume 恢复原会话，不重放历史", async () => {
  const f = await fixture(engine, undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  const saved = await f.history.read(task.id);
  expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
  await f.provider.readSessionState(task.id);
  expect(f.resumed).toHaveBeenCalledOnce();
  expect(f.resumed.mock.calls[0]?.[0].params).toMatchObject({
    sessionId: "native",
    mcpServers: [],
  });
  expect(f.loaded).not.toHaveBeenCalled();
  expect(await f.history.read(task.id)).toEqual(saved);
});

it("打开 ACP 已有聊天时先返回历史，发送复用后台恢复的会话", async () => {
  const f = await fixture("acp-antigravity-acp", undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await expect.poll(() => f.provider.hasPendingTurn(task.id)).toBe(false);
  const provider = await f.restart();
  const resume = Promise.withResolvers<Record<string, never>>();
  f.resumed.mockImplementationOnce(() => resume.promise);
  try {
    const snapshot = await provider.readTask(task.id, { checkWriteAccess: "background" });
    expect(snapshot.turns).toHaveLength(1);
    await expect.poll(() => f.resumed.mock.calls.length).toBe(1);
    const sent = provider.startConfiguredTurn(task.id, input);
    resume.resolve({});
    await sent;
    expect(f.resumed).toHaveBeenCalledOnce();
    expect(f.created).toHaveBeenCalledOnce();
    expect(f.loaded).not.toHaveBeenCalled();
  } finally {
    resume.resolve({});
  }
});

it.each(["运行中", "旧版缓存", "失败状态"])(
  "Codex 第二轮退出后重启补齐历史（%s）",
  async (kind) => {
    const done = Promise.withResolvers<undefined>();
    let count = 0;
    const f = await fixture("codex", async () => {
      if (++count === 2) await done.promise;
      return { stopReason: "end_turn" };
    });
    const { id } = await f.provider.startTask();
    await f.provider.startConfiguredTurn(id, input);
    await expect.poll(() => f.provider.hasPendingTurn(id)).toBe(false);
    expect(await f.history.hasCompleteHistory(id)).toBe(true);
    const root = (await readdir(f.history.directory)).find((name) => /^[a-f0-9]{64}$/.test(name));
    if (!root) throw new Error("缺少历史目录");
    const path = join(f.history.directory, root, "current");
    await f.provider.startConfiguredTurn(id, input);
    const pointer = JSON.parse(await readFile(path, "utf8")) as { turnPending?: boolean };
    done.resolve(undefined);
    await expect.poll(() => f.provider.hasPendingTurn(id)).toBe(false);
    expect(await f.history.hasCompleteHistory(id)).toBe(true);

    // 模拟强退时只提交了第一轮，启动清理已将目录状态重置为空闲。
    const provider = await f.restart();
    const row = f.tasks.get(id);
    if (!row) throw new Error("测试任务缺失");
    if (kind !== "运行中") delete pointer.turnPending;
    await writeFile(path, JSON.stringify(pointer));
    f.tasks.set(id, {
      ...row,
      status: kind === "失败状态" ? "failed" : "idle",
      updatedAt: kind === "旧版缓存" ? Date.now() / 1000 + 60 : 1,
    });
    const replay = f.loaded.getMockImplementation();
    if (!replay) throw new Error("缺少历史回放");
    f.loaded.mockImplementationOnce(async (context) => {
      await replay(context);
      for (const [sessionUpdate, text] of [
        ["user_message_chunk", "下一条指令"],
        ["agent_message_chunk", "关闭前的进度"],
      ] as const) {
        await context.client.notify(acp.methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: { sessionUpdate, messageId: sessionUpdate, content: { type: "text", text } },
        });
      }
      return {};
    });
    const writes: unknown[] = [];
    provider.subscribeEvents((event) => {
      if (event.type === "acp.write_access.updated") writes.push(event.payload);
    });
    const options = { checkWriteAccess: "background", summary: true } as const;
    const first = await provider.readTask(id, options);
    expect(first.turns).toHaveLength(1);
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ access: "writable", historyChanged: true });
    const refreshed = await provider.readTask(id, options);
    expect(refreshed.turns).toHaveLength(2);
    expect(refreshed.turns[1]?.items).toMatchObject([
      { text: "下一条指令" },
      { text: "关闭前的进度" },
    ]);
    await expect.poll(() => writes[1]).toEqual({ access: "writable" });
  },
);

it("Codex 冷恢复配置失败后释放写入权，重新打开可恢复原会话", async () => {
  const f = await fixture("codex", undefined, undefined, { persistConfiguration: true });
  const option = { id: "fast", name: "快速模式", type: "boolean" as const, currentValue: false };
  f.created.mockReturnValue({ sessionId: "native", configOptions: [option] });
  f.resumed.mockReturnValue({ configOptions: [option] });
  const set = vi.fn(() => ({ configOptions: [{ ...option, currentValue: true }] }));
  f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
  const task = await f.provider.startTask();
  await f.provider.setSessionConfiguration(task.id, option.id, true);
  await f.provider.startConfiguredTurn(task.id, input);
  await expect.poll(() => f.provider.hasPendingTurn(task.id)).toBe(false);
  const saved = await f.history.read(task.id);
  const provider = await f.restart();
  set.mockImplementationOnce(() => {
    throw new Error("配置暂不可用");
  });
  const onEvent = vi.fn<AgentProviderEventListener>();
  const unsubscribe = provider.subscribeEvents(onEvent);
  const readOptions = { checkWriteAccess: "background" } as const;
  try {
    await expect(provider.readTask(task.id, readOptions)).resolves.toMatchObject({
      turns: saved.turns,
      writeAccess: "checking",
    });
    await expect
      .poll(
        () =>
          onEvent.mock.calls.find(([event]) => event.type === "acp.write_access.updated")?.[0]
            .payload,
      )
      .toEqual({ access: "unavailable" });
    expect(f.closed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: { sessionId: "native" } }),
    );
    await provider.unsubscribeTask(task.id);
    await provider.readTask(task.id, readOptions);
    await expect
      .poll(() =>
        onEvent.mock.calls.some(
          ([event]) =>
            event.type === "acp.write_access.updated" && event.payload.access === "writable",
        ),
      )
      .toBe(true);
    expect(f.resumed).toHaveBeenCalledTimes(2);
    expect(f.created).toHaveBeenCalledOnce();
    expect(await f.history.read(task.id)).toEqual(saved);
    expect((await provider.readSessionState(task.id)).configOptions[0]?.currentValue).toBe(true);
  } finally {
    unsubscribe();
  }
});

it.each([
  ["codex", "resume", "writable"],
  ["codex", "external", "external"],
  ["codex", "snapshot-retry", "writable"],
  ["claude", "resume", "writable"],
  ["claude", "failure", "unavailable"],
  ["acp-antigravity-acp", "resume", "writable"],
  ["acp-codefree-o", "load", "writable"],
  ["acp-test", "unsupported", "unavailable"],
] as const)("先返回 %s 的 ACP 正文，再公布写入权（%s）", async (engine, outcome, access) => {
  const f = await fixture(engine, undefined, undefined, {
    capabilities:
      outcome === "unsupported"
        ? {}
        : outcome === "load"
          ? { loadSession: true }
          : { sessionCapabilities: { resume: {} } },
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await expect.poll(() => f.provider.hasPendingTurn(task.id)).toBe(false);
  const provider = await f.restart();
  const restore = Promise.withResolvers<Record<string, never>>();
  const native = outcome === "load" ? f.loaded : f.resumed;
  native.mockImplementationOnce(() => restore.promise);
  const readSavedHistory = f.history.read.bind(f.history);
  const historyRead = vi.spyOn(f.history, "read");
  const onEvent = vi.fn();
  const unsubscribe = provider.subscribeEvents(onEvent);
  try {
    const readOptions = { checkWriteAccess: "background" } as const;
    if (outcome === "snapshot-retry") {
      historyRead.mockImplementationOnce(async (...args) => {
        provider.publishTaskTitle(task.id, "读取期间变更的标题");
        return readSavedHistory(...args);
      });
    }
    const snapshot =
      outcome === "snapshot-retry"
        ? (
            await readTaskWithCheckpoint(provider, task.id, readOptions, () => 0, {
              timeoutMs: 750,
            })
          )?.snapshot
        : await provider.readTask(task.id, readOptions);
    expect(snapshot).toMatchObject({ writeAccess: "checking", turns: [{ status: "completed" }] });
    if (outcome !== "unsupported") {
      await expect.poll(() => native.mock.calls.length).toBe(1);
      expect(onEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "acp.write_access.updated" }),
      );
    }
    if (outcome === "external") {
      restore.reject(
        new acp.RequestError(-32600, "busy", {
          reason: "thread_active_writer",
          threadId: "native",
        }),
      );
    } else if (outcome === "failure") restore.reject(new Error("restore failed"));
    else restore.resolve({});
    await vi.waitFor(() => {
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: task.id,
          type: "acp.write_access.updated",
          payload: { access },
        }),
      );
    });
    expect(historyRead).toHaveBeenCalledTimes(outcome === "snapshot-retry" ? 2 : 1);
    expect(f.created).toHaveBeenCalledOnce();
    if (outcome === "unsupported" || outcome === "load") expect(f.resumed).not.toHaveBeenCalled();
    if (outcome !== "load") expect(f.loaded).not.toHaveBeenCalled();
  } finally {
    restore.resolve({});
    unsubscribe();
  }
});

it("ACP 回合从提交开始计时，包含冷会话初始化等待", async () => {
  const f = await fixture("acp-antigravity-acp");
  const task = await f.provider.startTask();
  const startedAt = new Date("2026-11-30T00:00:00.000Z");
  const initializedAt = new Date("2026-11-30T00:00:10.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(startedAt);
  f.created.mockImplementationOnce(() => {
    vi.setSystemTime(initializedAt);
    return { sessionId: "native" };
  });
  try {
    const turn = await f.provider.startConfiguredTurn(task.id, input);
    expect(turn.startedAt).toBe(startedAt.toISOString());
    await expect.poll(() => f.provider.hasPendingTurn(task.id)).toBe(false);
    expect((await f.history.read(task.id)).turns[0]?.startedAt).toBe(startedAt.toISOString());
  } finally {
    vi.useRealTimers();
  }
});

it("本地缺少历史时请求完整重放", async () => {
  const f = await fixture(engine, undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
  });
  const task = await f.provider.startTask();
  const stored = f.tasks.get(task.id);
  if (!stored) throw new Error("缺少测试任务");
  stored.sessionId = "existing";
  const snapshot = await f.provider.readTask(task.id);
  {
    expect(f.loaded).toHaveBeenCalledOnce();
    expect(f.resumed).not.toHaveBeenCalled();
    expect(snapshot.turns).toHaveLength(1);
  }
  expect(f.created).not.toHaveBeenCalled();
});

it("退订关闭会话并保留原生会话身份", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = await fixture(engine, undefined, undefined, {
      capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
    });
    const task = await f.provider.startTask();
    await f.provider.readSessionState(task.id);
    expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
    expect(await f.provider.unsubscribeTask(task.id)).toBe("notLoaded");
    await f.provider.readSessionState(task.id);
    expect(f.loaded).toHaveBeenCalledOnce();
    expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
    await vi.advanceTimersByTimeAsync(30_000);
    await f.provider.readSessionState(task.id);
    expect(f.connected).toHaveBeenCalledOnce();
    expect(f.resumed).toHaveBeenCalledOnce();
    expect(f.created).toHaveBeenCalledOnce();
    expect(f.closed).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("仅 resume 期间新写入的回合不能掩盖旧历史缺口", async () => {
  const capabilities: AgentCapabilities = {
    loadSession: true,
    sessionCapabilities: { resume: {}, close: {}, list: {} },
  };
  const f = await fixture(engine, undefined, undefined, { capabilities });
  const task = await f.provider.startTask();
  const stored = f.tasks.get(task.id);
  if (!stored) throw new Error("缺少测试任务");
  stored.sessionId = "existing";
  // 先用真实计时器等历史落盘，再模拟空闲时钟，避免依赖文件 I/O 时序。
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  expect(await f.history.hasTurns(task.id)).toBe(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
    await vi.advanceTimersByTimeAsync(30_000);
    await f.provider.readSessionState(task.id);
    expect(f.resumed).toHaveBeenCalledOnce();
    expect(f.loaded).toHaveBeenCalledOnce();
    expect(await f.history.hasCompleteHistory(task.id)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("回收未关闭会话的容量，不中断其他任务的回合", async () => {
  const prompt = Promise.withResolvers<{ stopReason: "end_turn" }>();
  const f = await fixture(engine, () => prompt.promise, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
  });
  let next = 0;
  f.created.mockImplementation(() => ({ sessionId: String(++next) }));
  const running = await f.provider.startTask();
  try {
    await f.provider.startConfiguredTurn(running.id, input);
    for (let i = 0; i < 63; i++) {
      const task = await f.provider.startTask();
      await f.provider.readSessionState(task.id);
      expect(await f.provider.unsubscribeTask(task.id)).toBe("unsubscribed");
    }
    expect(f.connected).toHaveBeenCalledOnce();
    expect(await f.provider.unsubscribeTask(running.id)).toBe("busy");
  } finally {
    prompt.resolve({ stopReason: "end_turn" });
  }
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(running.id)).toBe(false);
  });
  const nextTask = await f.provider.startTask();
  await f.provider.readSessionState(nextTask.id);
  await f.provider.readSessionState(running.id);
  expect(f.connected).toHaveBeenCalledOnce();
  expect(f.resumed).not.toHaveBeenCalled();
  expect(f.closed).toHaveBeenCalledTimes(63);
});

it("v1 未声明 close 时退订保留暖绑定，不重新 load 或消耗额外会话", async () => {
  const f = await fixture(engine, undefined, undefined, { capabilities: { loadSession: true } });
  const task = await f.provider.startTask();
  await f.provider.readSessionState(task.id);
  await f.provider.unsubscribeTask(task.id);
  await f.provider.readSessionState(task.id);
  expect(f.created).toHaveBeenCalledOnce();
  expect(f.loaded).not.toHaveBeenCalled();
  expect(f.closed).not.toHaveBeenCalled();
});

it("最小 v1 Agent 的临时生成连续超过容量时安全回收独占闲置连接", async () => {
  const f = await fixture(engine, undefined, undefined, { capabilities: {} });
  let sequence = 0;
  f.created.mockImplementation(() => ({
    sessionId: `temporary-${String(++sequence)}`,
    configOptions: [],
  }));
  for (let i = 0; i < 65; i++) {
    await expect(
      f.provider.generateText("生成", undefined, new AbortController().signal),
    ).resolves.toBe("ACP 回答");
  }
  expect(f.connected).toHaveBeenCalledTimes(2);
  expect(f.closed).not.toHaveBeenCalled();
});

it("Codex 在下一次发送前刷新账号配置，并恢复同一条会话", async () => {
  const f = await fixture("codex", undefined, undefined, {
    capabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
  });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  await f.provider.preview(async (connection) => {
    connection.routeChanged = () => Promise.resolve(true);
    await Promise.resolve();
  });
  await f.provider.startConfiguredTurn(task.id, input);
  await vi.waitFor(() => {
    expect(f.provider.hasPendingTurn(task.id)).toBe(false);
  });
  expect(f.created).toHaveBeenCalledOnce();
  expect(f.resumed.mock.calls[0]?.[0].params.sessionId).toBe("native");
});

it("恢复和接续接受同一目录别名，拒绝不同目录", async () => {
  const f = await fixture("codex", undefined, undefined, { persistConfiguration: true });
  const { id } = await f.provider.startTask();
  const task = f.tasks.get(id);
  const init = f.provider.initialization;
  if (!task || !init) throw new Error("未创建任务");
  await init.prepare(task, "native");
  const alias = join(task.cwd, "alias");
  await symlink(task.cwd, alias, "junction");
  await expect(init.read({ ...task, cwd: alias })).resolves.toMatchObject({ sessionId: "native" });
  await expect(init.read({ ...task, cwd: init.directory })).rejects.toThrow("身份");
  await expect(
    validateTaskContinuation(task, { ...task, id: "other", provider: "claude", cwd: alias }),
  ).resolves.toBe(task);
});
