import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEngine } from "@codexly/protocol";
import { AcpAgentCatalog } from "./agent-catalog.js";
import { agentBinaryTarget, type RegistryAgent } from "./agent-installer.js";
import { NativeAgentCli } from "./agent-native-cli.js";
import { codefreeAgent } from "./agent-registry.js";
import snapshot from "./registry-snapshot.json" with { type: "json" };
const directories: string[] = [];
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/manifests/")) {
        return Promise.resolve(
          Response.json({
            ...antigravityRelease,
            version: "1.5.24",
            url: antigravityRelease.url.replace("1.5.25", "1.5.24"),
          }),
        );
      }
      return Promise.resolve(Response.json(snapshot));
    }),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function fixture(found: string[] = [], readyForAutoEnable?: () => Promise<boolean>) {
  const path = await mkdtemp(join(tmpdir(), "acp-catalog-"));
  directories.push(path);
  const install = vi.fn((_agent: RegistryAgent) =>
    Promise.resolve({ command: "/runtime/node", args: ["/agent/index.js"] }),
  );
  const catalog = new AcpAgentCatalog(path, {
    find: (name) => Promise.resolve(found.includes(name) ? `/bin/${name}` : undefined),
    connected: () => Promise.resolve(true),
    install,
    ...(readyForAutoEnable ? { readyForAutoEnable } : {}),
  });
  return { catalog, install, path };
}
async function enable(catalog: AcpAgentCatalog, engine: AgentEngine) {
  const agent = (await catalog.list(false)).agents.find((entry) => entry.engine === engine);
  if (!agent?.command) throw new Error("测试 Agent 未安装");
  await catalog.configure({
    engine,
    name: agent.name,
    command: agent.command,
    args: agent.args ?? [],
    enabled: true,
  });
}
test("首次发现只启用已连接 Agent，暂时失败可重试，明确关闭后不再自动启用", async () => {
  const connected = vi
    .fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new Error("startup failed"))
    .mockResolvedValueOnce(true)
    .mockResolvedValue(true);
  const { catalog } = await fixture(["codex", "opencode"], connected);
  const first = await catalog.list();
  expect(first.agents.find(({ engine }) => engine === "codex")).toMatchObject({
    installed: true,
    enabled: false,
  });
  expect(first.agents.find(({ engine }) => engine === "codex")?.error).toBeDefined();
  expect(await catalog.command("acp-opencode")).toMatchObject({ command: "/bin/opencode" });
  await catalog.refresh();
  const command = await catalog.command("codex");
  await catalog.configure({ ...command, engine: "codex", name: "Codex", enabled: false });
  await catalog.refresh();
  await expect(catalog.command("codex")).rejects.toThrow("启用");
  expect(connected).toHaveBeenCalledTimes(3);
});
test("空电脑不会安装 Codex 或 Claude", async () => {
  const { catalog, install } = await fixture();
  expect((await catalog.list()).agents.filter((a) => a.installed)).toEqual([]);
  expect(install).not.toHaveBeenCalled();
});
test.skipIf(process.platform === "win32")(
  "宿主以精简 PATH 启动时从 Bash 配置发现全局 Agent，刷新重新读取配置",
  async () => {
    const { path, install } = await fixture();
    const first = join(path, "first bin");
    const second = join(path, "second bin");
    await mkdir(first);
    await mkdir(second);
    await writeFile(join(path, ".bash_profile"), "printf 'login startup\\n'\n");
    const shellConfig = join(path, ".bashrc");
    const select = (directory: string) =>
      writeFile(shellConfig, `printf 'interactive startup\\n'\nexport PATH="${directory}:$PATH"\n`);
    await select(first);
    await writeFile(join(first, "opencode"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(second, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const catalog = new AcpAgentCatalog(join(path, "catalog"), { install }, undefined, {
      HOME: path,
      SHELL: "/bin/bash",
      PATH: "/usr/bin:/bin",
    });
    expect(
      (await catalog.list()).agents.find(({ engine }) => engine === "acp-opencode"),
    ).toMatchObject({
      detected: true,
      installed: true,
      command: await realpath(join(first, "opencode")),
    });
    await select(second);
    const refreshed = await catalog.refresh();
    expect(refreshed.agents.find(({ engine }) => engine === "acp-antigravity-acp")).toMatchObject({
      detected: true,
      installed: true,
      command: await realpath(join(second, "agy")),
    });
  },
);
test("直接复用全局 Codex 与 Claude ACP 适配器", async () => {
  const { catalog, install } = await fixture(["codex-acp", "claude-agent-acp", "codex"]);
  const { agents } = await catalog.list();
  expect(agents.slice(0, 2)).toMatchObject([
    { engine: "codex", detected: true, installed: true, command: "/bin/codex-acp" },
    { engine: "claude", detected: true, installed: true, command: "/bin/claude-agent-acp" },
  ]);
  expect(install).not.toHaveBeenCalled();
});
test.skipIf(process.platform === "win32")(
  "Shell 无法启动时仍能找到 PNPM_HOME 和 Bun 的全局命令",
  async () => {
    const { path, install } = await fixture();
    await mkdir(join(path, "pnpm"));
    await mkdir(join(path, ".bun", "bin"), { recursive: true });
    await writeFile(join(path, "pnpm", "opencode"), "", { mode: 0o755 });
    await writeFile(join(path, ".bun", "bin", "agy"), "", { mode: 0o755 });
    const catalog = new AcpAgentCatalog(join(path, "catalog"), { install }, undefined, {
      HOME: path,
      SHELL: "/bin/false",
      PATH: "/usr/bin:/bin",
      PNPM_HOME: join(path, "pnpm"),
    });
    const { agents } = await catalog.list();
    expect(agents.find(({ engine }) => engine === "acp-antigravity-acp")).toMatchObject({
      detected: true,
      command: await realpath(join(path, ".bun", "bin", "agy")),
    });
    expect(agents.find(({ engine }) => engine === "acp-opencode")).toMatchObject({
      detected: true,
      command: await realpath(join(path, "pnpm", "opencode")),
    });
  },
);
test("启动和刷新只探测五个精选 Agent，拒绝安装或新增登记非精选 Agent", async () => {
  const { path, install } = await fixture();
  const firstProbe = Promise.withResolvers<undefined>();
  const find = vi
    .fn<(name: string) => Promise<string | undefined>>()
    .mockImplementation((name) => Promise.resolve(name === "gemini" ? "/bin/gemini" : undefined))
    .mockReturnValueOnce(firstProbe.promise);
  const catalog = new AcpAgentCatalog(path, { find, install });
  const first = catalog.list();
  expect(catalog.progress().discovery).toEqual({ checked: 0, total: 5 });
  firstProbe.resolve(undefined);
  const engines = ["codex", "claude", "acp-antigravity-acp", "acp-codefree-o", "acp-opencode"];
  expect((await first).agents.map(({ engine }) => engine)).toEqual(engines);
  expect((await catalog.refresh()).agents.map(({ engine }) => engine)).toEqual(engines);
  expect(find.mock.calls.flat()).not.toContain("gemini");
  await expect(catalog.install("acp-gemini")).rejects.toThrow("精选");
  await expect(catalog.update("acp-gemini")).rejects.toThrow("精选");
  await expect(
    catalog.configure({
      engine: "acp-gemini",
      name: "Gemini",
      command: "/bin/gemini",
      args: ["--acp"],
      enabled: false,
    }),
  ).rejects.toThrow("精选");
  expect(install).not.toHaveBeenCalled();
});
test("只为检测到的 CLI 自动安装适配器，原生 ACP 直接复用", async () => {
  const { catalog, install } = await fixture(["codex", "opencode"]);
  serveCodexVersion("2.13.0");
  const page = await catalog.list();
  expect(page.agents.find((a) => a.engine === "codex")?.installed).toBe(true);
  expect(page.agents.find((a) => a.engine === "acp-opencode")?.installed).toBe(true);
  expect(page.agents.find((a) => a.engine === "claude")?.installed).toBe(false);
  expect(install).toHaveBeenCalledTimes(1);
  expect(await catalog.runtimeVersion("codex")).toBe("2.13.0");
  await enable(catalog, "codex");
  expect((await catalog.command("codex")).env).not.toHaveProperty("CODEX_PATH");
});
test("发现 Antigravity 时只使用官方 agy acp", async () => {
  const { catalog, install } = await fixture(["agy", "agy_acp_server"]);
  await catalog.list();
  await enable(catalog, "acp-antigravity-acp");
  expect(await catalog.command("acp-antigravity-acp")).toMatchObject({
    command: "/bin/agy",
    args: ["acp"],
  });
  expect(install).not.toHaveBeenCalled();
});
const antigravityRelease = {
  version: "1.5.25",
  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-fixture/cli.tar.gz",
  sha512: "a".repeat(128),
};
test("更新提醒只检查已启用 Agent，复用官方目录且跳过同版", async () => {
  const { catalog, install } = await fixture();
  await catalog.install("codex");
  await catalog.install("claude");
  await catalog.install("acp-codefree-o");
  await catalog.install("acp-antigravity-acp");
  await catalog.install("acp-opencode");
  for (const engine of ["codex", "claude", "acp-codefree-o"] as const) {
    await catalog.configure({
      ...(await catalog.command(engine, true)),
      engine,
      name: engine,
      enabled: true,
    });
  }
  const fetch = vi.fn((url: string) => {
    if (url.includes("registry.npmjs.org"))
      return Promise.resolve(Response.json({ version: "99.0.0" }));
    if (url.includes("/manifests/")) return Promise.resolve(Response.json(antigravityRelease));
    return Promise.resolve(
      Response.json({
        version: snapshot.version,
        agents: snapshot.agents.map((agent) =>
          agent.id === "codex-acp"
            ? {
                ...agent,
                version: "99.0.0",
                distribution: { npx: { package: "@zed-industries/codex-acp@99.0.0" } },
              }
            : agent,
        ),
      }),
    );
  });
  vi.stubGlobal("fetch", fetch);
  await catalog.list(false);
  expect(fetch).not.toHaveBeenCalled();
  const page = await catalog.list(false, true);
  expect(page.agents.filter((agent) => agent.updateVersion)).toMatchObject([
    { engine: "codex", updateVersion: "99.0.0" },
  ]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining("agentclientprotocol.com"),
    expect.anything(),
  );
  expect(install).toHaveBeenCalledTimes(5);
});
test("本机 Antigravity 显示实际版本，查询官方清单后调用原生更新", async () => {
  const { catalog, path, install } = await fixture();
  const engine = "acp-antigravity-acp";
  const command = join(path, "agy.exe");
  let version = "1.5.24";
  vi.spyOn(NativeAgentCli.prototype, "version").mockImplementation(() => Promise.resolve(version));
  const upgrade = vi.spyOn(NativeAgentCli.prototype, "upgrade").mockImplementation(() => {
    version = antigravityRelease.version;
    return Promise.resolve();
  });
  const fetch = vi.fn(() => Promise.resolve(Response.json(antigravityRelease)));
  vi.stubGlobal("fetch", fetch);
  await catalog.configure({ engine, name: "Antigravity", command, args: ["acp"], enabled: false });
  await enable(catalog, engine);
  const row = async () =>
    (await catalog.list(false)).agents.find((agent) => agent.engine === engine);
  expect(await row()).toMatchObject({ command, canUpdate: true, installedVersion: "1.5.24" });
  expect(fetch).not.toHaveBeenCalled();
  await catalog.update(engine);
  expect(await row()).toMatchObject({ command, installedVersion: "1.5.25", enabled: true });
  expect(upgrade).toHaveBeenCalledWith(expect.objectContaining({ command }), "1.5.25", ["update"]);
  expect(fetch).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/antigravity-cli-auto-updater-[^/]+\/manifests\/.+\.json$/),
    expect.anything(),
  );
  await catalog.update(engine);
  expect(upgrade).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
});
test("托管 Antigravity 按官方清单安装并在清单无效时保留现有版本", async () => {
  const { catalog, install, path } = await fixture();
  const engine = "acp-antigravity-acp";
  install.mockResolvedValue({ command: join(path, "agy.exe"), args: ["acp"] });
  await catalog.install(engine);
  await enable(catalog, engine);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...antigravityRelease, sha512: "invalid" }))
    .mockResolvedValueOnce(Response.json(antigravityRelease));
  vi.stubGlobal("fetch", fetch);
  await expect(catalog.update(engine)).rejects.toThrow("发布清单");
  expect(install).toHaveBeenCalledOnce();
  await catalog.update(engine);
  expect(install).toHaveBeenLastCalledWith(
    expect.objectContaining({ version: antigravityRelease.version }),
    expect.any(String),
    expect.any(AbortSignal),
    expect.any(Function),
  );
  const release = install.mock.lastCall?.[0];
  expect(release?.distribution.binary?.[agentBinaryTarget()]).toMatchObject({
    archive: antigravityRelease.url,
    sha512: antigravityRelease.sha512,
    args: ["acp", "--process-per-session"],
  });
  expect((await catalog.list(false)).agents.find((agent) => agent.engine === engine)).toMatchObject(
    { installedVersion: antigravityRelease.version },
  );
  // CLI 在后台原地更新时，目录读取和更新判断都使用实际的二进制版本。
  vi.spyOn(NativeAgentCli.prototype, "version").mockResolvedValue("1.6.0");
  fetch.mockResolvedValueOnce(Response.json(antigravityRelease));
  await catalog.update(engine);
  expect(install).toHaveBeenCalledTimes(2);
  expect(await catalog.runtimeVersion(engine)).toBe("1.6.0");
});
test("旧 Antigravity 注册只启动 agy 并在发现后保存新命令", async () => {
  const engine = "acp-antigravity-acp";
  const { catalog, path } = await fixture(["agy", "agy_acp_server"]);
  const env = { EXAMPLE: "keep" };
  await writeFile(
    join(path, engine + ".json"),
    JSON.stringify({
      engine,
      name: "Google Antigravity",
      command: "/old/agy_acp_server.par",
      args: ["--uid="],
      enabled: true,
      env,
    }),
  );
  const command = { command: "/bin/agy", args: ["acp"], env };
  expect(await catalog.command(engine)).toEqual(command);
  expect((await catalog.list()).agents.find((entry) => entry.engine === engine)).toMatchObject({
    command: command.command,
    args: command.args,
    enabled: true,
  });
  expect(await catalog.command(engine)).toEqual(command);
});
test("只有旧 Antigravity 可执行文件时提示更新，禁止启动旧适配器", async () => {
  const engine = "acp-antigravity-acp";
  const { catalog, install, path } = await fixture(["agy_acp_server"]);
  expect((await catalog.list()).agents.find((entry) => entry.engine === engine)?.installed).toBe(
    false,
  );
  await catalog.configure({
    engine,
    name: "Antigravity",
    command: "/old/agy_acp_server.exe",
    args: [],
    enabled: false,
  });
  await enable(catalog, engine);
  await expect(catalog.command(engine)).rejects.toThrow("更新 Antigravity");
  install.mockResolvedValue({ command: join(path, "agy.exe"), args: ["acp"] });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(antigravityRelease))),
  );
  await catalog.update(engine);
  expect(await catalog.command(engine, true)).toMatchObject({
    command: join(path, "agy.exe"),
    args: ["acp"],
  });
});
test("内置 CodeFree O 自动通过本机 CLI 启动无界面服务", async () => {
  const { catalog, install } = await fixture(["codefree-o"]);
  const engine = "acp-codefree-o";
  expect((await catalog.list()).agents.find((agent) => agent.engine === engine)).toMatchObject({
    name: "CodeFree O",
    detected: true,
    installed: true,
    enabled: false,
  });
  await enable(catalog, engine);
  expect(await catalog.command(engine)).toMatchObject({
    command: "/bin/codefree-o",
    args: ["serve"],
  });
  expect(install).not.toHaveBeenCalled();
});
test("旧 CodeFree O 安装记录自动使用新适配器", async () => {
  const { catalog } = await fixture();
  await catalog.configure({
    engine: "acp-codefree-o",
    name: "CodeFree O",
    command: "/bin/codefree-o.exe",
    args: ["acp"],
    enabled: true,
  });
  await enable(catalog, "acp-codefree-o");
  expect(await catalog.command("acp-codefree-o")).toMatchObject({
    command: "/bin/codefree-o.exe",
    args: ["serve"],
  });
});
test("已启用的本机 CodeFree O 只提醒升级到当前应用内置版本", async () => {
  const { catalog, path, install } = await fixture();
  const command = join(path, "codefree-o.exe");
  let version = "1.11.2";
  vi.spyOn(NativeAgentCli.prototype, "version").mockImplementation(() => Promise.resolve(version));
  const upgrade = vi.spyOn(NativeAgentCli.prototype, "upgrade").mockImplementation((_, target) => {
    version = target;
    return Promise.resolve();
  });
  const registration = {
    engine: "acp-codefree-o" as const,
    name: "CodeFree O",
    command,
    args: ["serve"],
  };
  const { engine } = registration;
  await catalog.configure({ ...registration, enabled: false });
  await catalog.configure({ ...registration, enabled: true });
  const fetch = vi.fn(() => Promise.resolve(Response.json({ version: "99.0.0" })));
  vi.stubGlobal("fetch", fetch);
  const row = async (checkUpdates = false) =>
    (await catalog.list(false, checkUpdates)).agents.find((agent) => agent.engine === engine);
  expect(await row(true)).toMatchObject({
    canUpdate: true,
    installedVersion: "1.11.2",
    updateVersion: "1.12.0",
  });
  await catalog.update(engine);
  expect(await row()).toMatchObject({
    command,
    canUpdate: true,
    installedVersion: codefreeAgent.version,
  });
  expect(await row(true)).not.toHaveProperty("updateVersion");
  expect(upgrade).toHaveBeenCalledWith(
    expect.objectContaining({ command }),
    codefreeAgent.version,
    ["upgrade", codefreeAgent.version],
  );
  version = "99.0.0";
  expect(await row(true)).not.toHaveProperty("updateVersion");
  await catalog.update(engine);
  expect(upgrade).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});
test("托管 CodeFree O 安装和更新使用内置的兼容版本", async () => {
  const { catalog, install, path } = await fixture();
  const engine = "acp-codefree-o";
  expect((await catalog.list()).agents.find((agent) => agent.engine === engine)).toMatchObject({
    installed: false,
  });
  expect(install).not.toHaveBeenCalled();
  const fetch = vi.fn(() => Promise.resolve(Response.json({ version: "99.0.0" })));
  vi.stubGlobal("fetch", fetch);
  await catalog.install(engine);
  await enable(catalog, engine);
  expect(install).toHaveBeenCalledWith(
    expect.objectContaining({
      version: "1.12.0",
      distribution: { npx: { package: "@srdcloud/codefree-o@1.12.0", args: ["serve"] } },
    }),
    expect.any(String),
    expect.any(AbortSignal),
    expect.any(Function),
  );
  await catalog.update(engine);
  expect(install).toHaveBeenCalledOnce();
  await setInstalledVersion(path, engine, "1.0.0");
  await catalog.update(engine);
  expect(install).toHaveBeenCalledTimes(2);
  expect(install.mock.lastCall?.[0]).toEqual(codefreeAgent);
  expect(await catalog.runtimeVersion(engine)).toBe(codefreeAgent.version);
  expect(fetch).not.toHaveBeenCalled();
});
test.each([
  ["codex", "CODEX_PATH"],
  ["claude", "CLAUDE_CODE_EXECUTABLE"],
] as const)("托管 %s 忽略已失效的旧原生路径，保留私有环境与显式命令", async (engine, key) => {
  const { catalog, path } = await fixture();
  await catalog.install(engine);
  const installed = await catalog.command(engine, true);
  const executable = join(path, "old-binary");
  await catalog.configure({
    ...installed,
    engine,
    name: engine,
    enabled: true,
    env: { [key]: executable, EXTRA: "keep" },
  });
  await enable(catalog, engine);
  expect(await catalog.command(engine)).toEqual({ ...installed, env: { EXTRA: "keep" } });
  await writeFile(executable, "", { mode: 0o700 });
  const env = { [key]: executable, EXTRA: "keep" };
  expect((await catalog.command(engine, true)).env).toEqual(env);
  await rm(executable);
  await catalog.configure({
    ...installed,
    command: "/custom/agent",
    engine,
    name: engine,
    enabled: true,
    env,
  });
  await enable(catalog, engine);
  expect((await catalog.command(engine)).env).toEqual(env);
});
test("手动安装合并并发请求，重建后读取配置", async () => {
  const { catalog, install, path } = await fixture();
  await Promise.all([catalog.install("acp-opencode"), catalog.install("acp-opencode")]);
  expect(install).toHaveBeenCalledTimes(1);
  const next = new AcpAgentCatalog(path, { find: () => Promise.resolve(undefined), install });
  expect(
    (await next.list(false)).agents.find((agent) => agent.engine === "acp-opencode")?.command,
  ).toBe("/runtime/node");
});
test("安装失败保持未安装并允许重试", async () => {
  const { catalog, install } = await fixture();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(catalog.install("claude")).rejects.toThrow("HTTP 503");
  expect(install).not.toHaveBeenCalled();
  expect(await catalog.runtimeVersion("claude")).toBeUndefined();
  install.mockRejectedValueOnce(new Error("offline"));
  await expect(catalog.install("claude")).rejects.toThrow("offline");
  expect((await catalog.list()).agents.find((a) => a.engine === "claude")?.installed).toBe(false);
  await catalog.install("claude");
});
test("旧版自定义 Agent 仍可使用私有环境，公开列表不泄露凭据", async () => {
  const { catalog, path } = await fixture();
  const registration = {
    engine: "acp-my-agent",
    name: "My Agent",
    command: "/path with spaces/agent",
    args: ["--acp"],
    env: { API_KEY: "secret" },
    enabled: false,
  } as const;
  await writeFile(join(path, "acp-my-agent.json"), JSON.stringify(registration));
  await catalog.configure({ ...registration, name: "My legacy Agent", args: ["--acp"] });
  const rows = (await catalog.list()).agents;
  expect(rows.find(({ engine }) => engine === "acp-my-agent")).toMatchObject({
    name: "My legacy Agent",
    installed: true,
    detected: false,
    enabled: false,
  });
  expect(JSON.stringify(rows)).not.toContain("secret");
  await enable(catalog, "acp-my-agent");
  expect((await catalog.command("acp-my-agent")).env).toEqual({ API_KEY: "secret" });
  await expect(catalog.command("acp-unknown")).rejects.toThrow();
});
test("新登记和重复安装保持关闭，启用前核验当前连接", async () => {
  const { path, install } = await fixture();
  const connected = vi.fn().mockResolvedValue(false);
  const catalog = new AcpAgentCatalog(path, {
    find: () => Promise.resolve(undefined),
    install,
    connected,
  });
  const engine = "acp-opencode" as const;
  await catalog.install(engine);
  await catalog.install(engine);
  const command = await catalog.command(engine, true);
  const registration = { ...command, engine, name: "OpenCode", enabled: true };
  await expect(catalog.command(engine)).rejects.toThrow("启用");
  await expect(catalog.configure(registration)).rejects.toThrow("请先登录账号或连接自定义 API");
  expect(connected).toHaveBeenLastCalledWith(engine);
  await expect(catalog.command(engine)).rejects.toThrow("启用");

  connected.mockResolvedValue(true);
  await catalog.configure(registration);
  expect(await catalog.command(engine)).toEqual(command);
  await catalog.configure({ ...registration, enabled: false });
  await expect(catalog.command(engine)).rejects.toThrow("启用");
  expect(connected).toHaveBeenCalledTimes(2);

  await catalog.configure({ ...registration, command: "/different/agent" });
  await expect(catalog.command(engine)).rejects.toThrow("启用");
  expect(connected).toHaveBeenCalledTimes(2);
});
test("刷新只发现新增 CLI，保持用户停用与私有配置", async () => {
  const found: string[] = [];
  const { catalog } = await fixture(found);
  await catalog.list();
  found.push("opencode");
  expect((await catalog.refresh()).agents.find((a) => a.engine === "acp-opencode")?.enabled).toBe(
    false,
  );
  await catalog.configure({
    engine: "acp-opencode",
    name: "我的 OpenCode",
    command: "/custom/opencode",
    args: ["--acp"],
    env: { KEY: "private" },
    enabled: false,
  });
  const page = await catalog.refresh();
  expect(page.agents.find((a) => a.engine === "acp-opencode")).toMatchObject({
    enabled: false,
    name: "我的 OpenCode",
    command: "/custom/opencode",
  });
  expect(JSON.stringify(page)).not.toContain("private");
});
test("关闭目录取消正在安装的任务，不发布迟到安装记录", async () => {
  const { path } = await fixture();
  const started = Promise.withResolvers<undefined>();
  const catalog = new AcpAgentCatalog(path, {
    find: () => Promise.resolve(undefined),
    install: (_entry, _directory, signal) =>
      new Promise((_resolve, reject) => {
        started.resolve(undefined);
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("安装已取消"));
          },
          { once: true },
        );
      }),
  });
  const install = catalog.install("codex");
  const rejected = expect(install).rejects.toThrow("安装已取消");
  await started.promise;
  await catalog.close();
  await rejected;
  expect((await catalog.list(false)).agents.find((a) => a.engine === "codex")?.installed).toBe(
    false,
  );
});

test("后台安装期间可以独立读取当前 Agent、阶段和检测数量", async () => {
  const { path } = await fixture();
  const installing = Promise.withResolvers<undefined>();
  const finish = Promise.withResolvers<undefined>();
  const catalog = new AcpAgentCatalog(path, {
    find: (name) => Promise.resolve(name === "codex" ? "/bin/codex" : undefined),
    install: async (_entry, _directory, _signal, report) => {
      report({ stage: "downloading", received: 25, total: 100 });
      installing.resolve(undefined);
      await finish.promise;
      return { command: "/adapter", args: [] };
    },
  });
  const discovery = catalog.list();
  try {
    await installing.promise;
    const progress = catalog.progress();
    expect(progress.discovery?.checked).toBeGreaterThan(0);
    expect(progress.discovery?.total).toBeGreaterThanOrEqual(progress.discovery?.checked ?? 0);
    expect(progress).toMatchObject({
      operations: [
        {
          engine: "codex",
          action: "automatic",
          progress: { stage: "downloading", received: 25, total: 100 },
        },
      ],
    });
  } finally {
    finish.resolve(undefined);
    await discovery;
  }
  expect(catalog.progress()).toEqual({ operations: [] });
});

function serveCodexVersion(version?: string) {
  const entry = snapshot.agents.find((agent) => agent.id === "codex-acp");
  if (!entry) throw new Error("快照缺少 Codex");
  const release = version
    ? {
        ...entry,
        version,
        distribution: { npx: { package: `@agentclientprotocol/codex-acp@${version}` } },
      }
    : entry;
  const fetch = vi.fn(() =>
    Promise.resolve(Response.json({ version: "1.0.0", agents: [release] })),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

test("首次安装和移除后重装 Codex 都重新查询官方版本", async () => {
  const { catalog, install } = await fixture();
  serveCodexVersion("2.13.0");
  await catalog.install("codex");
  expect(install.mock.lastCall?.[0].distribution.npx?.package).toBe(
    "@agentclientprotocol/codex-acp@2.13.0",
  );
  expect(await catalog.runtimeVersion("codex")).toBe("2.13.0");

  await catalog.remove("codex");
  serveCodexVersion("2.14.0");
  await catalog.install("codex");
  expect(install.mock.lastCall?.[0].distribution.npx?.package).toBe(
    "@agentclientprotocol/codex-acp@2.14.0",
  );
  expect(await catalog.runtimeVersion("codex")).toBe("2.14.0");
});

test.each(["current", "newer"])("已安装版本为 %s 时只检查官方目录", async (version) => {
  const { catalog, install, path } = await fixture();
  await catalog.install("codex");
  await enable(catalog, "codex");
  const fetch = serveCodexVersion();
  if (version === "newer") await setInstalledVersion(path, "codex", "9999.0.0");
  const installed = (await catalog.list(false)).agents.find((agent) => agent.engine === "codex");

  // 模拟旧页面或另一宿主仍提交更新请求，验证服务端独立阻止重复下载和降级。
  await catalog.update("codex");

  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    expect.any(Object),
  );
  expect(install).toHaveBeenCalledTimes(1);
  expect(installed?.canUpdate).toBe(true);
  expect((await catalog.list(false)).agents.find((agent) => agent.engine === "codex")).toEqual(
    installed,
  );
});

async function setInstalledVersion(path: string, engine: string, version: string) {
  const file = join(path, `${engine}.json`);
  const record = JSON.parse(await readFile(file, "utf8")) as { managed: { version: string } };
  record.managed.version = version;
  await writeFile(file, JSON.stringify(record));
}

test("并行更新合并检查，目录不可达时保留安装", async () => {
  const { catalog, install } = await fixture();
  await catalog.install("codex");
  await enable(catalog, "codex");
  const first = await catalog.command("codex", true);
  const checked = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<undefined>();
  const fetch = vi.fn(() => {
    entered.resolve(undefined);
    return checked.promise;
  });
  vi.stubGlobal("fetch", fetch);

  const failed = expect(
    Promise.all([catalog.update("codex"), catalog.update("codex")]),
  ).rejects.toThrow("获取 ACP 更新目录失败（HTTP 503）");
  await entered.promise;
  expect(catalog.progress().operations).toMatchObject([
    { engine: "codex", action: "update", progress: { stage: "checking" } },
  ]);
  checked.resolve(new Response(null, { status: 503 }));
  await failed;

  expect(fetch).toHaveBeenCalledOnce();
  expect(install).toHaveBeenCalledOnce();
  expect(await catalog.command("codex", true)).toEqual(first);
  expect(catalog.progress().operations).toEqual([]);
});

test("更新保留启用状态和私有环境，失败时保留原运行时", async () => {
  const { path } = await fixture();
  let version = 0;
  const catalog = new AcpAgentCatalog(path, {
    connected: () => Promise.resolve(true),
    install: async (_entry, directory, _signal, report) => {
      report({ stage: "installing" });
      await mkdir(directory, { recursive: true });
      if (++version === 2) throw new Error("offline");
      const command = join(directory, "agent");
      await writeFile(command, String(version));
      return { command, args: [], env: { DEFAULT: "new" } };
    },
  });
  await catalog.install("codex");
  await enable(catalog, "codex");
  serveCodexVersion("3.0.0");
  const installed = (await catalog.list(false)).agents.find((a) => a.engine === "codex");
  const first = await catalog.command("codex", true);
  const oldHost = join(dirname(first.command), "codex-code-mode-host");
  await writeFile(oldHost, "旧进程按需启动的辅助程序");
  await expect(catalog.update("codex")).rejects.toThrow("offline");
  expect(await catalog.command("codex", true)).toEqual(first);
  expect(await readFile(first.command, "utf8")).toBe("1");
  expect(
    (await catalog.list(false)).agents.find((a) => a.engine === "codex")?.installedVersion,
  ).toBe(installed?.installedVersion);
  await catalog.configure({
    ...first,
    name: "我的 Codex",
    engine: "codex",
    enabled: false,
    env: { CODEX_PATH: "/bin/codex" },
  });
  await expect(catalog.update("codex")).rejects.toThrow("启用");
  await enable(catalog, "codex");
  await catalog.update("codex");
  const row = (await catalog.list(false)).agents.find((a) => a.engine === "codex");
  expect(row).toMatchObject({
    enabled: true,
    name: "我的 Codex",
    installedVersion: "3.0.0",
    canUpdate: true,
  });
  expect(row?.environmentKeys).toContain("CODEX_PATH");
  if (!row?.command) throw new Error("更新后缺少运行时路径");
  expect(await readFile(row.command, "utf8")).toBe("3");
  // 已启动的进程仍按旧路径查找配套工具。新连接改用新版本时，旧路径必须继续可读。
  expect(await readFile(oldHost, "utf8")).toBe("旧进程按需启动的辅助程序");
  await catalog.update("codex");
  expect(version).toBe(3);
  await catalog.remove("codex");
  await expect(readFile(oldHost)).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["legacy", "revision", "missing"])(
  "升级后修复 %s 托管 Codex 并保留注册配置",
  async (layout) => {
    const { path } = await fixture();
    const runtime = join(path, "runtimes", "codex");
    const revision = "revision-12345678-1234-1234-1234-123456789abc";
    const oldRoot = layout === "legacy" ? runtime : join(runtime, revision);
    const adapter = "node_modules/@agentclientprotocol/codex-acp";
    const platform = `${process.platform}-${process.arch}`;
    const executable = process.platform === "win32" ? ".exe" : "";
    const target = process.arch === "arm64" ? "aarch64" : "x86_64";
    const triple =
      process.platform === "darwin"
        ? `${target}-apple-darwin`
        : process.platform === "win32"
          ? `${target}-pc-windows-msvc`
          : `${target}-unknown-linux-musl`;
    const createRuntime = async (root: string, withHost: boolean) => {
      const openai = join(root, "node_modules", "@openai");
      const cli = join(openai, "codex");
      const native = join(openai, `codex-${platform}`);
      const bin = join(native, "vendor", triple, "bin");
      const entry = join(root, adapter, "dist", "index.js");
      await Promise.all(
        [bin, cli, dirname(entry)].map((directory) => mkdir(directory, { recursive: true })),
      );
      await Promise.all([
        writeFile(entry, ""),
        writeFile(join(root, adapter, "package.json"), JSON.stringify({ version: "2.12.1" })),
        writeFile(join(native, "package.json"), "{}"),
        writeFile(join(cli, "package.json"), JSON.stringify({ version: "0.172.0" })),
        writeFile(join(bin, `codex${executable}`), "", { mode: 0o700 }),
        ...(withHost
          ? [writeFile(join(bin, `codex-code-mode-host${executable}`), "", { mode: 0o700 })]
          : []),
      ]);
      return entry;
    };
    const oldEntry =
      layout === "missing"
        ? join(oldRoot, adapter, "dist", "index.js")
        : await createRuntime(oldRoot, false);
    const original = {
      engine: "codex",
      name: "我的 Codex",
      command: process.execPath,
      args: [oldEntry, "--custom"],
      env: { CODEX_HOME: path },
      enabled: true,
      ...(layout !== "legacy" ? { managed: { version: "2.12.1", revision } } : {}),
    };
    const record = join(path, "codex.json");
    await writeFile(record, JSON.stringify(original));
    const install = vi.fn(async (_agent: unknown, directory: string) => ({
      command: process.execPath,
      args: [await createRuntime(directory, true), "--default"],
    }));
    const catalog = new AcpAgentCatalog(path, { install });
    install.mockRejectedValueOnce(new Error("offline"));
    await expect(catalog.command("codex")).rejects.toThrow("offline");
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual(original);
    install.mockImplementationOnce(async (_agent, directory) => ({
      command: process.execPath,
      args: [await createRuntime(directory, false)],
    }));
    await expect(catalog.command("codex")).rejects.toThrow("Code Mode");
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual(original);

    const [command, concurrent] = await Promise.all([
      catalog.command("codex"),
      catalog.command("codex"),
    ]);
    expect(command).toEqual(concurrent);
    expect(command.args[0]).not.toBe(original.args[0]);
    expect(command.args[1]).toBe("--custom");
    expect(command.env).toEqual(original.env);
    expect(install).toHaveBeenLastCalledWith(
      expect.objectContaining({
        version: "2.12.1",
        distribution: { npx: { package: "@agentclientprotocol/codex-acp@2.12.1" } },
      }),
      expect.any(String),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(await new AcpAgentCatalog(path, { install }).command("codex")).toEqual(command);
    expect(install).toHaveBeenCalledTimes(3);
  },
);

test("移除清理私有运行时但不删除本机命令，重新检测不会恢复已移除的 Agent", async () => {
  const { path } = await fixture();
  const native = join(path, "native");
  await writeFile(native, "keep");
  const catalog = new AcpAgentCatalog(path, {
    find: (name) => Promise.resolve(name === "opencode" ? native : undefined),
    install: async (_entry, directory) => {
      await mkdir(directory, { recursive: true });
      const command = join(directory, "agent");
      await writeFile(command, "managed");
      return { command, args: [] };
    },
  });
  await catalog.list();
  await catalog.install("codex");
  const { command } = await catalog.command("codex", true);
  await catalog.remove("codex");
  await catalog.remove("acp-opencode");
  await expect(readFile(command)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(native, "utf8")).toBe("keep");
  const restarted = new AcpAgentCatalog(path, {
    find: (name) => Promise.resolve(name === "opencode" ? native : undefined),
  });
  expect((await restarted.refresh()).agents.filter((a) => a.installed)).toEqual([]);
  await expect(restarted.command("acp-opencode")).rejects.toThrow("安装并启用");
  await catalog.install("acp-opencode");
  expect((await catalog.command("acp-opencode", true)).command).not.toBe(native);
});

test("停用后重新扫描和检查更新都不探测本机 CLI", async () => {
  const { path } = await fixture();
  const find = vi.fn(() => Promise.resolve(undefined));
  const version = vi.spyOn(NativeAgentCli.prototype, "version").mockResolvedValue("1.5.24");
  const catalog = new AcpAgentCatalog(path, { find });
  const engine = "acp-antigravity-acp";
  await catalog.configure({
    engine,
    name: "Antigravity",
    command: "/bin/agy",
    args: ["acp"],
    enabled: false,
  });
  await catalog.refresh();
  await catalog.list(false, true);
  await catalog.runtimeVersion(engine);
  await expect(catalog.command(engine, true)).rejects.toThrow("启用");
  await expect(catalog.update(engine)).rejects.toThrow("启用");
  expect(version).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalledWith("agy");
  expect(find).not.toHaveBeenCalledWith("antigravity");
  expect(fetch).not.toHaveBeenCalled();
});
