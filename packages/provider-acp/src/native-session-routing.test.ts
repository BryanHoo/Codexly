import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { writeFile, rm } from "node:fs/promises";
import { fixture, input } from "./provider.test-support.js";
import { launchNativeSession, nativeRevision } from "./native-session-routing.js";

it.each(["acp-codefree-o"] as const)(
  "%s 跨供应商恢复保留原会话，旧模型仍可用也切到当前供应商",
  async (engine) => {
    const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
    const f = await fixture(engine, prompt, undefined, { persistConfiguration: true });
    const old = "legacy/other/model",
      model = "custom.foo/nested/model";
    const option = {
      id: "model",
      category: "model",
      type: "select" as const,
      name: "模型",
      currentValue: old,
      options: [old, model].map((value) => ({ value, name: value })),
    };
    f.created.mockReturnValue({ sessionId: "original", configOptions: [option] });
    f.resumed.mockReturnValue({ configOptions: [option] });
    f.loaded.mockResolvedValue({ configOptions: [option] });
    const set = vi.fn(({ params }: acp.AgentRequestContext<acp.SetSessionConfigOptionRequest>) => ({
      configOptions: [{ ...option, currentValue: String(params.value) }],
    }));
    f.app.onRequest(acp.methods.agent.session.setConfigOption, set);
    const task = await f.provider.startTask();
    await f.provider.startConfiguredTurn(task.id, input);
    await vi.waitFor(() => {
      expect(f.provider.hasPendingTurn(task.id)).toBe(false);
    });
    const restarted = await f.restart();
    const root = f.history.directory;
    const path = join(root, "opencode.jsonc");
    await writeFile(path, '{ // active\n "model": "' + model + '", }');
    await restarted.preview(async (connection) => {
      await launchNativeSession(
        engine,
        { OPENCODE_TEST_HOME: root, OPENCODE_CONFIG_DIR: root },
        root,
        () => Promise.resolve({ connection, close: () => Promise.resolve() }),
      );
    });
    await restarted.startConfiguredTurn(task.id, input);
    await vi.waitFor(() => {
      expect(restarted.hasPendingTurn(task.id)).toBe(false);
    });
    expect(f.created).toHaveBeenCalledOnce();
    expect(set).toHaveBeenCalledOnce();
    expect(set.mock.calls[0]?.[0].params).toMatchObject({ sessionId: "original", value: model });
    expect(prompt).toHaveBeenCalledTimes(2);
  },
);

it("目标供应商不可用仍能读取历史，禁止误发到旧地址", async () => {
  const prompt = vi.fn(() => Promise.resolve({ stopReason: "end_turn" as const }));
  const f = await fixture("acp-codefree-o", prompt);
  const task = await f.provider.startTask();
  const record = f.tasks.get(task.id);
  if (!record) throw new Error("任务缺失");
  f.tasks.set(task.id, { ...record, sessionId: "native" });
  f.loaded.mockResolvedValue({
    configOptions: [
      {
        id: "model",
        category: "model",
        name: "模型",
        type: "select",
        currentValue: "old/model",
        options: [{ value: "old/model", name: "Old" }],
      },
    ],
  });
  await f.provider.preview((connection) => {
    connection.nativeModel = "new/model";
    return Promise.resolve();
  });
  await f.provider.readSessionState(task.id);
  expect(f.loaded).toHaveBeenCalledOnce();
  await expect(f.provider.startConfiguredTurn(task.id, input)).rejects.toThrow("当前供应商");
  expect(prompt).not.toHaveBeenCalled();
});

it.each([
  ["claude", "settings.json"],
  ["claude", ".credentials.json"],
  ["acp-codefree-o", "opencode.jsonc"],
  ["acp-codefree-o", "codefree.json"],
  ["acp-codefree-o", "codefree.jsonc"],
  ["acp-qwen-code", "settings.json"],
] as const)("%s %s 更改和删除都会刷新配置身份", async (engine, name) => {
  const f = await fixture(engine);
  const root = f.history.directory;
  const env = {
    CLAUDE_CONFIG_DIR: root,
    QWEN_HOME: root,
    OPENCODE_CONFIG_DIR: root,
    OPENCODE_TEST_HOME: root,
  };
  const revision = () => nativeRevision(engine, env, root);
  const before = await revision();
  await writeFile(join(root, name), '{"key":"private"}');
  const after = await revision();
  expect(after).not.toEqual(before);
  expect(after).not.toContain("private");
  await rm(join(root, name));
  expect(await revision()).toEqual(before);
});
