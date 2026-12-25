import { QueryClient } from "@tanstack/react-query";
import type { AcpConfigOption, AcpConfigPreview, AgentEngine } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import {
  modelScopedAcpOptions,
  readCachedAcpPreview,
  rememberAcpModelOptions,
  resetAcpModelOverrides,
  retryMissingAcpPreview,
  updateAcpPreviewOptions,
  warmAcpPreviews,
} from "./acp-preview-cache.js";

it("宿主快照立即展示，后台刷新保留预计等待期间从真实会话学到的配置", async () => {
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
    const warm = warmAcpPreviews(
      cache,
      ["codex"],
      () => refreshed.promise,
      1_000,
      () => Promise.resolve(snapshot),
    );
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
    rememberAcpModelOptions(cache, "claude", [{ ...model, currentValue: "two" }, mode, two]);
    expect(readCachedAcpPreview(cache, "claude")).toMatchObject({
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
    if (engine === "claude") return Promise.reject(new Error("ACP_AUTH_REQUIRED"));
    return Promise.resolve(preview);
  });
  const engines = ["codex", "claude", "acp-codefree-o"] as const;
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
  const initial = warmAcpPreviews(cache, ["claude", "codex"], load);
  const stopped = warmAcpPreviews(cache, [], load);
  pending.resolve(null);
  await Promise.all([initial, stopped]);
  expect(load.mock.calls[0]?.[1].aborted).toBe(true);
  expect(load.mock.calls.map(([engine]) => engine)).toEqual(["claude"]);
  await warmAcpPreviews(cache, ["codex"], load);
  expect(load.mock.calls.map(([engine]) => engine)).toEqual(["claude", "codex"]);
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
