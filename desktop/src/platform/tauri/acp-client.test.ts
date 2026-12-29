import { expect, it, vi } from "vitest";
import { TauriCatalogClient } from "./catalog-client.js";
import type { InvokeImplementation } from "./native-client.js";

it("ACP 全局读取和布尔配置写入直接调用原生白名单，不初始化旧引擎", async () => {
  const invoke = vi.fn(async () => ({}));
  const ensureRuntime = vi.fn(async () => undefined);
  const client = new TauriCatalogClient({ invoke: invoke as InvokeImplementation, ensureRuntime });
  await client.getAcpAgent("acp-fixture");
  await client.logoutAcpAgent("acp-fixture");
  await client.getAcpAgentCatalog();
  await client.updateAcpDefaults("codex", { enabled: false });
  await client.setAcpDefaultConfig("acp-fixture", "enabled", false);
  expect(ensureRuntime).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "codex",
    method: "agents.list",
    params: { refresh: false, cached: false },
  });
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "acp-fixture",
    method: "agent.inspect",
    params: {},
  });
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "acp-fixture",
    method: "agent.logout",
    params: {},
  });
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "codex",
    method: "settings.write",
    params: { values: { enabled: false } },
  });
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "acp-fixture",
    method: "settings.config.write",
    params: { configId: "enabled", value: false },
  });
});

it("认证取消发送原请求身份，不关闭其他任务", async () => {
  const invoke = vi.fn((command: string) =>
    command === "acp_agent_request" ? new Promise(() => undefined) : Promise.resolve({}),
  );
  const client = new TauriCatalogClient({
    invoke: invoke as InvokeImplementation,
    ensureRuntime: vi.fn(async () => undefined),
  });
  const controller = new AbortController();
  const request = client.authenticateAcpAgent("acp-fixture", "oauth", { signal: controller.signal });
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "acp_agent_request",
      expect.objectContaining({ requestId: expect.any(String) }),
    ),
  );
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenCalledWith(
    "cancel_native_request",
    expect.objectContaining({ requestId: expect.any(String) }),
  );
});

it("预先取消的配置写入不提交", async () => {
  const invoke = vi.fn(async () => ({}));
  const client = new TauriCatalogClient({ invoke: invoke as InvokeImplementation });
  const controller = new AbortController();
  controller.abort();
  await expect(
    client.updateAcpDefaults("codex", {}, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).not.toHaveBeenCalled();
});

it("草稿预览只传项目身份、配置和值，不启动旧 Codex", async () => {
  const invoke = vi.fn(async () => ({ configOptions: [], values: { enabled: false } }));
  const ensureRuntime = vi.fn();
  const client = new TauriCatalogClient({
    invoke: invoke as never,
    ensureRuntime,
    connectEvents: () => Promise.resolve(),
  });
  await client.previewAcpConfig("p", "acp-fixture", { values: { enabled: false } });
  expect(invoke).toHaveBeenCalledWith("acp_agent_request", {
    engine: "acp-fixture",
    method: "settings.preview",
    params: { projectId: "p", values: { enabled: false } },
  });
  expect(ensureRuntime).not.toHaveBeenCalled();
});

it("API Key 表单凭据完整通过 IPC 发送给共享宿主", async () => {
  const invoke = vi.fn(async () => ({}));
  const client = new TauriCatalogClient({
    invoke: invoke as InvokeImplementation,
    ensureRuntime: vi.fn(async () => undefined),
  });
  await client.authenticateAcpAgent("codex", "api-key", {
    credentials: { apiKey: "private-form-key" },
  });
  expect(invoke).toHaveBeenCalledWith(
    "acp_agent_request",
    expect.objectContaining({
      engine: "codex",
      method: "agent.authenticate",
      params: { methodId: "api-key", credentials: { apiKey: "private-form-key" } },
    }),
  );
});
