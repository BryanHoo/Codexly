import * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parse } from "smol-toml";
import { readNativeConnection } from "./native-connection.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection } from "./connection.js";
import { AcpSettingsStore } from "./settings-store.js";
import { AcpProviderRouting } from "./provider-routing.js";

async function fixture(enabled = true) {
  const root = await mkdtemp(join(tmpdir(), "acp-routing-"));
  const a = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  const b = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
  let current: acp.ProviderCurrentConfig | null = null;
  const set = vi.fn(({ params }: acp.AgentRequestContext<acp.SetProviderRequest>) => {
    if (params.baseUrl === "https://failed.example") throw acp.RequestError.invalidParams();
    current = { apiType: params.apiType, baseUrl: params.baseUrl };
    return {};
  });
  const disable = vi.fn(() => {
    current = null;
    return {};
  });
  const peer = acp
    .agent({ name: "routing" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: "test-agent", version: "1" },
      agentCapabilities: enabled ? { providers: {} } : {},
    }))
    .onRequest(acp.methods.agent.providers.list, () => ({
      providers: [
        { providerId: "openai", required: false, supported: ["openai"], current },
        { providerId: "main", required: true, supported: ["openai", "anthropic"], current: null },
        { providerId: "gateway", required: false, supported: ["openai"], current },
        { providerId: "anthropic", required: false, supported: ["anthropic"], current },
      ],
    }))
    .onRequest(acp.methods.agent.providers.set, set)
    .onRequest(acp.methods.agent.providers.disable, disable)
    .connect({ readable: a.readable, writable: b.writable });
  const connection = await AcpConnection.connect({ readable: b.readable, writable: a.writable });
  const store = new AcpSettingsStore(root, undefined, undefined, { CLAUDE_CONFIG_DIR: root });
  const routing = new AcpProviderRouting("claude", store);
  return {
    root,
    connection,
    store,
    routing,
    set,
    disable,
    async close() {
      connection.close();
      peer.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("供应商配置精确使用 ACP 标识和协议，私有保存 headers，公开响应不回显", async () => {
  const f = await fixture();
  try {
    const config = {
      providerId: "gateway",
      apiType: "openai",
      baseUrl: "https://gateway.example",
      headers: { authorization: "Bearer private-secret" },
    };
    expect(await f.routing.configure(f.connection, config)).toMatchObject({
      restartRequired: true,
      providers: [
        { providerId: "openai" },
        { providerId: "main" },
        { providerId: "gateway", current: { baseUrl: config.baseUrl } },
        { providerId: "anthropic" },
      ],
    });
    expect(f.set.mock.calls[0]?.[0].params).toEqual(config);
    expect(JSON.stringify(await f.routing.list(f.connection))).not.toContain("private-secret");
    expect(await readFile(join(f.root, "claude.json"), "utf8")).toContain("private-secret");
    await expect(
      f.routing.configure(f.connection, { ...config, baseUrl: "https://failed.example" }),
    ).rejects.toThrow();
    expect((await f.store.read("claude")).providers?.["gateway"]?.baseUrl).toBe(config.baseUrl);
    f.set.mockClear();
    await new AcpProviderRouting("claude", f.store).restore(f.connection);
    expect(f.set.mock.calls[0]?.[0].params).toEqual(config);
    await expect(f.routing.disable(f.connection, "main")).rejects.toThrow("必需");
    expect(f.disable).not.toHaveBeenCalled();
    await f.routing.disable(f.connection, "gateway");
    expect((await f.store.read("claude")).providers).toEqual({});
    f.disable.mockClear();
    await new AcpProviderRouting("claude", f.store).restore(f.connection);
    expect(f.disable).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("未协商、不存在的供应商与协议不触发配置请求", async () => {
  const f = await fixture(false);
  try {
    await expect(f.routing.list(f.connection)).rejects.toThrow("不支持");
    await expect(
      f.routing.configure(f.connection, {
        providerId: "gateway",
        apiType: "openai",
        baseUrl: "https://gateway.example",
      }),
    ).rejects.toThrow("不支持");
    expect(f.set).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("表单密钥只在原地址复用，切换供应商不能带出旧凭据", async () => {
  const f = await fixture();
  try {
    await writeFile(
      join(f.root, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: "native-key", ANTHROPIC_BASE_URL: "https://first.example" },
      }),
    );
    const routing = f.routing;
    const first = await routing.configure(f.connection, {
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://first.example",
    });
    expect(f.set.mock.calls.at(-1)?.[0].params.headers).toEqual({
      Authorization: "Bearer native-key",
    });
    expect(JSON.stringify(first)).not.toContain("native-key");
    await routing.configure(f.connection, {
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://second.example",
      headers: { Authorization: "Bearer replaced-key" },
    });
    await routing.configure(f.connection, {
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://second.example",
    });
    expect(f.set.mock.calls.at(-1)?.[0].params.headers).toEqual({
      Authorization: "Bearer replaced-key",
    });
    await routing.configure(f.connection, {
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://third.example",
    });
    expect(f.set.mock.calls.at(-1)?.[0].params.headers).toEqual({});
  } finally {
    await f.close();
  }
});

it("Codex 验证后原子写回当前全局配置，随后外部切换立即生效，校验失败保留原文件", async () => {
  const f = await fixture();
  const env = { CODEX_HOME: f.root };
  const store = new AcpSettingsStore(join(f.root, "settings"), undefined, undefined, env);
  const routing = new AcpProviderRouting("codex", store);
  const path = join(f.root, "config.toml");
  const config = {
    providerId: "openai",
    apiType: "openai",
    baseUrl: "https://custom.example/v1",
    headers: { Authorization: "Bearer fresh-key" },
  };
  const previous =
    '# unrelated\nprofile="work"\n[profiles.work]\nmodel_provider="relay"\nmodel="example"\n[model_providers.relay]\nname="Original"\nbase_url="https://other.example"';
  try {
    await writeFile(path, previous);
    const page = await routing.configure(f.connection, config);
    expect(page.restartRequired).toBe(false);
    expect(JSON.stringify(page)).not.toContain("fresh-key");
    const written = await readFile(path, "utf8");
    expect(written).toContain("# unrelated");
    expect(parse(written)).toMatchObject({
      profiles: { work: { model_provider: "OpenAI", model: "example" } },
      model_providers: { relay: { name: "Original" }, OpenAI: { base_url: config.baseUrl } },
    });
    expect(await readNativeConnection("codex", env)).toMatchObject({
      baseUrl: config.baseUrl,
      headers: config.headers,
    });
    expect((await store.inspect("codex")).providers).toBeUndefined();
    await expect(
      routing.configure(f.connection, { ...config, baseUrl: "https://failed.example" }),
    ).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(written);
    await routing.disable(f.connection, "openai");
    expect(await readFile(path, "utf8")).not.toContain("fresh-key");
    await writeFile(path, previous);
    expect((await routing.list(f.connection)).providers[0]?.current?.baseUrl).toBe(
      "https://other.example",
    );
  } finally {
    await f.close();
  }
});

it("Claude main 写回全局，切换地址或禁用会清理原密钥并保留其他设置", async () => {
  const f = await fixture();
  const path = join(f.root, "settings.json");
  const config = { providerId: "anthropic", apiType: "anthropic", baseUrl: "https://new.example" };
  try {
    await writeFile(
      path,
      JSON.stringify({
        permissions: { allow: ["Read"] },
        env: {
          KEEP: "yes",
          ANTHROPIC_BASE_URL: "https://old.example",
          ANTHROPIC_API_KEY: "old-key",
        },
      }),
    );
    const page = await f.routing.configure(f.connection, {
      ...config,
      providerId: "main",
      headers: { "x-api-key": "new-key" },
    });
    expect(page.restartRequired).toBe(false);
    expect(page.providers[1]?.current?.baseUrl).toBe(config.baseUrl);
    expect(JSON.stringify(page)).not.toContain("new-key");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      permissions: { allow: ["Read"] },
      env: { KEEP: "yes", ANTHROPIC_BASE_URL: config.baseUrl, ANTHROPIC_API_KEY: "new-key" },
    });
    expect((await f.store.inspect("claude")).providers).toBeUndefined();
    await expect(
      f.routing.configure(f.connection, {
        ...config,
        providerId: "main",
        baseUrl: "https://failed.example",
      }),
    ).rejects.toThrow();
    expect(await readFile(path, "utf8")).toContain("new-key");
    await f.routing.disable(f.connection, "anthropic");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      permissions: { allow: ["Read"] },
      env: { KEEP: "yes" },
    });
    await writeFile(path, "[invalid");
    await expect(f.routing.configure(f.connection, config)).rejects.toThrow("配置无效");
    expect(await readFile(path, "utf8")).toBe("[invalid");
  } finally {
    await f.close();
  }
});

it("Claude 校验期间发生外部编辑，原子保存拒绝覆盖", async () => {
  const f = await fixture();
  const path = join(f.root, "settings.json");
  const external = '{"theme":"dark"}';
  try {
    f.set.mockImplementationOnce(async () => {
      await writeFile(path, external);
      return {};
    });
    await expect(
      f.routing.configure(f.connection, {
        providerId: "main",
        apiType: "anthropic",
        baseUrl: "https://new.example",
        headers: { "x-api-key": "key" },
      }),
    ).rejects.toThrow("已更改");
    expect(await readFile(path, "utf8")).toBe(external);
  } finally {
    await f.close();
  }
});

it("通用 ACP 路由更新后旧连接失效，重新连接只恢复当前供应商", async () => {
  const f = await fixture();
  try {
    const routing = new AcpProviderRouting("acp-example", f.store);
    const launch = () =>
      Promise.resolve({ connection: f.connection, close: () => Promise.resolve() });
    await routing.launchTask(launch);
    expect(await f.connection.routeChanged?.()).toBe(false);
    const config = {
      providerId: "gateway",
      apiType: "openai",
      baseUrl: "https://current.example",
      headers: { Authorization: "Bearer fresh" },
    };
    await routing.configure(f.connection, config);
    expect(await f.connection.routeChanged?.()).toBe(true);
    f.set.mockClear();
    await routing.restore(f.connection);
    expect(f.set.mock.calls[0]?.[0].params).toEqual(config);
  } finally {
    await f.close();
  }
});
