import { QueryClient } from "@tanstack/react-query";
import type { AcpConfigOption, AcpConfigPreview, AgentEngine } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import {
  acpSettingsRefreshKey,
  invalidateAcpPreviews,
  modelScopedAcpOptions,
  readCachedAcpPreview,
  rememberAcpModelOptions,
  resetAcpModelOverrides,
  retryMissingAcpPreview,
  updateAcpPreviewOptions,
  warmAcpPreviews,
} from "./acp-preview-cache.js";

it("启动仅读宿主快照，主动刷新保留等待期间从真实会话学到的配置", async () => {
  const cache = new QueryClient();
  const model: AcpConfigOption = {
    id: "model",
    name: "模型",
    type: "select",
    category: "model",
    currentValue: "one",
    options: [
      { value: "one", name: "One" },
      { value: "two", name: "Two" },
    ],
  };
  const mode: AcpConfigOption = { id: "allow", name: "权限", type: "boolean", currentValue: false };
  const one: AcpConfigOption = {
    id: "effort",
    name: "思考",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "high", name: "高" }],
  };
  const two: AcpConfigOption = {
    ...one,
    currentValue: "low",
    options: [{ value: "low", name: "低" }],
  };
  const snapshot: AcpConfigPreview = {
    configOptions: [model, mode, one],
    values: { model: "one", allow: false, effort: "high" },
  };
  const refreshed = Promise.withResolvers<AcpConfigPreview>();
  try {
    const load = vi.fn(() => refreshed.promise);
    await warmAcpPreviews(cache, ["codex"], load, 1_000, () => Promise.resolve(snapshot));
    await vi.waitFor(() => {
      expect(readCachedAcpPreview(cache, "codex")).toEqual(snapshot);
    });
    expect(modelScopedAcpOptions(snapshot.configOptions, snapshot, { model: "two" })).toEqual({
      options: [model, mode],
      missingModel: { configId: "model", value: "two" },
    });
    const unsupported = { ...snapshot, modelOptions: [{ modelId: "two", configOptions: [] }] };
    expect(modelScopedAcpOptions(snapshot.configOptions, unsupported, { model: "two" })).toEqual({
      options: [model, mode],
    });
    expect(load).not.toHaveBeenCalled();
    const warm = invalidateAcpPreviews(cache, "codex");
    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledOnce();
    });
    rememberAcpModelOptions(cache, "codex", [{ ...model, currentValue: "two" }, two]);
    refreshed.resolve(snapshot);
    await warm;
    const current = readCachedAcpPreview(cache, "codex");
    expect(modelScopedAcpOptions(snapshot.configOptions, current, { model: "two" })).toEqual({
      options: [model, mode, two],
    });
    expect(
      resetAcpModelOverrides(
        snapshot.configOptions,
        current,
        { effort: "high", allow: true },
        "model",
        "two",
      ),
    ).toEqual({ allow: true });
    rememberAcpModelOptions(cache, "acp-fixture", [{ ...model, currentValue: "two" }, mode, two]);
    expect(readCachedAcpPreview(cache, "acp-fixture")).toMatchObject({
      configOptions: [{ ...model, currentValue: "" }],
      values: {},
      modelOptions: [{ modelId: "two", configOptions: [two] }],
    });
  } finally {
    cache.clear();
  }
});

it("按顺序跳过超时和掉线的 Agent，同次启动只读取一次", async () => {
  const cache = new QueryClient();
  const preview = { configOptions: [], values: { flag: false } };
  const load = vi.fn((engine: AgentEngine) => {
    if (engine === "codex") return new Promise<never>(() => undefined);
    if (engine === "acp-fixture") return Promise.reject(new Error("ACP_AUTH_REQUIRED"));
    return Promise.resolve(preview);
  });
  const engines = ["codex", "acp-fixture", "acp-codefree-o"] as const;
  try {
    const warm = warmAcpPreviews(cache, engines, load, 20);
    expect(load.mock.calls.map(([engine]) => engine)).toEqual(["codex"]);
    await Promise.all([warm, warmAcpPreviews(cache, engines, load, 20)]);
    expect(load.mock.calls.map(([engine]) => engine)).toEqual(engines);
    expect(readCachedAcpPreview(cache, "acp-codefree-o")).toEqual(preview);
    expect(readCachedAcpPreview(cache, "codex")).toBeUndefined();
  } finally {
    cache.clear();
  }
});

it("CodeFree O 冷启动超过八秒仍能写入模型，其他 Agent 保持原超时", async () => {
  const cache = new QueryClient();
  // 模拟第 9 秒返回的预览，避免在单测里实际等待冷启动。
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => (ms <= 9_000 ? AbortSignal.abort() : new AbortController().signal));
  try {
    const preview = { configOptions: [], values: { model: "one" } };
    await warmAcpPreviews(cache, ["acp-fixture", "acp-codefree-o"], () => Promise.resolve(preview));
    expect(readCachedAcpPreview(cache, "acp-fixture")).toBeUndefined();
    expect(readCachedAcpPreview(cache, "acp-codefree-o")).toEqual(preview);
  } finally {
    timeout.mockRestore();
    cache.clear();
  }
});

it("修改默认配置后直接更新选项，迟到的启动读取不能覆盖保存回执", async () => {
  const cache = new QueryClient();
  const response = Promise.withResolvers<NonNullable<ReturnType<typeof readCachedAcpPreview>>>();
  const load = vi.fn(() => response.promise);
  try {
    const initial = warmAcpPreviews(cache, ["codex"], load);
    updateAcpPreviewOptions(cache, "codex", [
      { id: "allow", name: "允许写入", type: "boolean", currentValue: false },
    ]);
    response.resolve({ values: { allow: true }, configOptions: [] });
    await initial;
    await warmAcpPreviews(cache, ["codex"], load);
    expect(readCachedAcpPreview(cache, "codex")?.values).toEqual({ allow: false });
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    cache.clear();
  }
});

it("禁用时取消在途预热并跳过排队项，重新启用后恢复", async () => {
  const cache = new QueryClient();
  const pending = Promise.withResolvers<null>();
  const load = vi.fn((_engine: AgentEngine, _signal: AbortSignal) => pending.promise);
  const initial = warmAcpPreviews(cache, ["acp-fixture", "codex"], load);
  const stopped = warmAcpPreviews(cache, [], load);
  pending.resolve(null);
  await Promise.all([initial, stopped]);
  expect(load.mock.calls[0]?.[1].aborted).toBe(true);
  expect(load.mock.calls.map(([engine]) => engine)).toEqual(["acp-fixture"]);
  await warmAcpPreviews(cache, ["codex"], load);
  expect(load.mock.calls.map(([engine]) => engine)).toEqual(["acp-fixture", "codex"]);
  cache.clear();
});

it("草稿等待启动探测时可取消，多个分屏只补读一次", async () => {
  const cache = new QueryClient();
  const pending = Promise.withResolvers<null>();
  const load = vi.fn(() => pending.promise);
  const closed = new AbortController();
  const active = new AbortController();
  try {
    const warm = warmAcpPreviews(cache, ["codex"], load);
    const retry = retryMissingAcpPreview(cache, "codex", closed.signal);
    closed.abort();
    pending.resolve(null);
    await Promise.all([warm, retry]);
    expect(load).toHaveBeenCalledTimes(1);
    await Promise.all([
      retryMissingAcpPreview(cache, "codex", active.signal),
      retryMissingAcpPreview(cache, "codex", active.signal),
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    cache.clear();
  }
});

it("设置检测抢占启动探测时先等它结束，补读期间打开菜单也只尝试一次", async () => {
  const cache = new QueryClient();
  const engine = "acp-codefree-o";
  const settings = Promise.withResolvers<boolean>();
  const result = Promise.withResolvers<null>();
  const load = vi.fn(() => result.promise).mockResolvedValueOnce(null);
  const retry = () => retryMissingAcpPreview(cache, engine, new AbortController().signal);
  try {
    await warmAcpPreviews(cache, [engine], load);
    const checking = cache.fetchQuery({
      queryKey: acpSettingsRefreshKey(engine),
      queryFn: () => settings.promise,
    });
    const startup = retry();
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    settings.resolve(true);
    await checking;
    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledTimes(2);
    });
    const menu = retry();
    result.resolve(null);
    await Promise.all([startup, menu]);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    cache.clear();
  }
});

it("Codex 只返回模式时草稿复用已有配置，查看模型时再补读目录", async () => {
  const cache = new QueryClient();
  const mode: AcpConfigOption = { id: "flag", name: "开关", type: "boolean", currentValue: true };
  const model: AcpConfigOption = {
    id: "model",
    name: "模型",
    type: "select",
    currentValue: "one",
    options: [{ value: "one", name: "One" }],
  };
  const load = vi
    .fn<() => Promise<AcpConfigPreview>>()
    .mockResolvedValueOnce({ configOptions: [mode], values: {} })
    .mockResolvedValue({ configOptions: [mode, model], values: {} });
  await warmAcpPreviews(cache, ["codex"], load);
  await retryMissingAcpPreview(cache, "codex", new AbortController().signal, "draft");
  expect(readCachedAcpPreview(cache, "codex")?.configOptions).toEqual([mode]);
  await retryMissingAcpPreview(cache, "codex", new AbortController().signal);
  expect(readCachedAcpPreview(cache, "codex")?.configOptions).toContainEqual(model);
  cache.clear();
});
