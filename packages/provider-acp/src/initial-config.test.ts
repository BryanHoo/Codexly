import { expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { AgentTurnNotSubmittedError } from "@codexly/core";
import { fixture, input } from "./provider.test-support.js";
import { prepareAcpDefaults } from "./configuration.js";

it("真实会话先应用宿主默认值，显式切换失败时不启动回合", async () => {
  const enabled = { id: "enabled", name: "开关", type: "boolean" as const };
  const initialize = vi.fn(() => Promise.resolve([{ ...enabled, currentValue: true }]));
  const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("claude", prompt, initialize);
  f.created.mockReturnValue({
    sessionId: "native",
    configOptions: [{ ...enabled, currentValue: false }],
  });
  const write = vi
    .fn()
    .mockRejectedValueOnce(new Error("无法切换"))
    .mockResolvedValue({
      configOptions: [{ ...enabled, currentValue: false }],
    });
  f.app.onRequest(acp.methods.agent.session.setConfigOption, write);
  const task = await f.provider.startTask();
  const request = { ...input, acpConfigOverrides: { enabled: false } };
  await expect(f.provider.startConfiguredTurn(task.id, request)).rejects.toBeInstanceOf(
    AgentTurnNotSubmittedError,
  );
  expect(prompt).not.toHaveBeenCalled();
  expect(initialize).toHaveBeenCalledBefore(write);
  await f.provider.startConfiguredTurn(task.id, request);
  await vi.waitFor(() => {
    expect(prompt).toHaveBeenCalledOnce();
  });
  expect(f.created).toHaveBeenCalledOnce();
});
it("首发配置失败明确未发送，重试沿用同一会话且只执行一次 prompt", async () => {
  const prompted = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("claude", prompted);
  f.created.mockReturnValue({
    sessionId: "native",
    configOptions: [{ id: "enabled", name: "开关", type: "boolean", currentValue: true }],
  });
  const set = vi
    .fn()
    .mockRejectedValueOnce(new Error("配置失败"))
    .mockResolvedValue({
      configOptions: [{ id: "enabled", name: "开关", type: "boolean", currentValue: false }],
    });
  f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
  const task = await f.provider.startTask();
  await expect(
    f.provider.startConfiguredTurn(task.id, input, { enabled: false }),
  ).rejects.toBeInstanceOf(AgentTurnNotSubmittedError);
  expect(prompted).not.toHaveBeenCalled();
  await f.provider.startConfiguredTurn(task.id, input, { enabled: false });
  await vi.waitFor(() => {
    expect(prompted).toHaveBeenCalledOnce();
  });
  expect(f.created).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledTimes(2);
});

it("任务已有消息后拒绝旧草稿的首发配置，不覆盖会话或再次发送", async () => {
  const f = await fixture("claude");
  f.created.mockReturnValue({
    sessionId: "native",
    configOptions: [{ id: "enabled", name: "开关", type: "boolean", currentValue: true }],
  });
  const set = vi.fn(() => ({ configOptions: [] }));
  f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, input);
  await expect(
    f.provider.startConfiguredTurn(task.id, input, { enabled: false }),
  ).rejects.toBeInstanceOf(AgentTurnNotSubmittedError);
  expect(set).not.toHaveBeenCalled();
});

it("标准 ACP 模型目录变化时重连并恢复原会话，只发送一次", async () => {
  const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("acp-opencode", prompt);
  const option = {
    id: "llm",
    name: "模型",
    category: "model",
    type: "select" as const,
    currentValue: "old",
    options: [{ name: "旧模型", value: "old" }],
  };
  const fresh = { ...option, options: [...option.options, { name: "新模型", value: "new" }] };
  f.created.mockReturnValue({ sessionId: "native", configOptions: [option] });
  f.loaded.mockResolvedValue({ configOptions: [fresh] });
  f.resumed.mockReturnValue({ configOptions: [fresh] });
  const set = vi.fn(() => ({ configOptions: [{ ...fresh, currentValue: "new" }] }));
  f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, { ...input, acpConfigOverrides: { llm: "new" } });
  await vi.waitFor(() => {
    expect(prompt).toHaveBeenCalledOnce();
  });
  expect(f.connected).toHaveBeenCalledTimes(2);
  expect(f.created).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ params: { sessionId: "native", configId: "llm", value: "new" } }),
  );
});

it("已下架的默认模型不会阻断用户显式选择新模型", async () => {
  const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture(
    "acp-opencode",
    prompt,
    async (connection, id, options, saved, overrides) => {
      const { configOptions } = await prepareAcpDefaults(
        connection,
        id,
        options,
        saved ?? { version: 1, configured: true, values: { model: "retired" } },
        undefined,
        false,
        overrides,
      );
      return configOptions;
    },
  );
  const model = {
    id: "model",
    type: "select" as const,
    name: "模型",
    currentValue: "new",
    options: [{ name: "新模型", value: "new" }],
  };
  f.created.mockReturnValue({ sessionId: "native", configOptions: [model] });
  const task = await f.provider.startTask();
  await f.provider.startConfiguredTurn(task.id, { ...input, acpConfigOverrides: { model: "new" } });
  await vi.waitFor(() => {
    expect(prompt).toHaveBeenCalledOnce();
  });
  expect(f.connected).toHaveBeenCalledOnce();
});

it("同一 Agent 有运行中的回合时保留连接和原回合", async () => {
  const started = Promise.withResolvers<undefined>();
  const completed = Promise.withResolvers<{ stopReason: "end_turn" }>();
  const f = await fixture("acp-opencode", () => {
    started.resolve(undefined);
    return completed.promise;
  });
  const model = {
    id: "model",
    type: "select" as const,
    name: "模型",
    currentValue: "old",
    options: [{ name: "旧模型", value: "old" }],
  };
  f.created
    .mockReturnValueOnce({ sessionId: "first", configOptions: [model] })
    .mockReturnValueOnce({ sessionId: "second", configOptions: [model] });
  const running = await f.provider.startTask();
  await f.provider.startConfiguredTurn(running.id, input);
  await started.promise;
  try {
    const draft = await f.provider.startTask();
    await expect(
      f.provider.startConfiguredTurn(draft.id, { ...input, acpConfigOverrides: { model: "new" } }),
    ).rejects.toBeInstanceOf(AgentTurnNotSubmittedError);
    expect(f.connected).toHaveBeenCalledOnce();
    expect(f.provider.hasPendingTurn(running.id)).toBe(true);
  } finally {
    completed.resolve({ stopReason: "end_turn" });
  }
});
