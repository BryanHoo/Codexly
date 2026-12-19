import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEngine } from "@codexly/protocol";
import { AcpAgentCatalog } from "./agent-catalog.js";
import type { RegistryAgent } from "./agent-installer.js";
import { NativeAgentCli } from "./agent-native-cli.js";
import { codefreeAgent, registry } from "./agent-registry.js";
const directories: string[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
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
  const { catalog } = await fixture(["codex", "codefree-o"], connected);
  const first = await catalog.list();
  expect(first.agents.find(({ engine }) => engine === "codex")).toMatchObject({
    installed: true,
    enabled: false,
  });
  expect(first.agents.find(({ engine }) => engine === "codex")?.error).toBeDefined();
  expect(await catalog.command("acp-codefree-o")).toMatchObject({ command: "/runtime/node" });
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
    await writeFile(join(first, "codefree-o-acp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(second, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const catalog = new AcpAgentCatalog(join(path, "catalog"), { install }, undefined, {
      HOME: path,
      SHELL: "/bin/bash",
      PATH: "/usr/bin:/bin",
    });
    expect(
      (await catalog.list()).agents.find(({ engine }) => engine === "acp-codefree-o"),
    ).toMatchObject({
      detected: true,
      installed: true,
      command: await realpath(join(first, "codefree-o-acp")),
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
    await writeFile(join(path, "pnpm", "codefree-o-acp"), "", { mode: 0o755 });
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
    expect(agents.find(({ engine }) => engine === "acp-codefree-o")).toMatchObject({
      detected: true,
      command: await realpath(join(path, "pnpm", "codefree-o-acp")),
    });
  },
);
test("启动和刷新只探测四个精选 Agent，拒绝安装或新增登记非精选 Agent", async () => {
  const { path, install } = await fixture();
  const firstProbe = Promise.withResolvers<undefined>();
  const find = vi
    .fn<(name: string) => Promise<string | undefined>>()
    .mockImplementation((name) => Promise.resolve(name === "gemini" ? "/bin/gemini" : undefined))
    .mockReturnValueOnce(firstProbe.promise);
  const catalog = new AcpAgentCatalog(path, { find, install });
  const first = catalog.list();
  expect(catalog.progress().discovery).toEqual({ checked: 0, total: 4 });
  firstProbe.resolve(undefined);
  const engines = ["codex", "claude", "acp-antigravity-acp", "acp-codefree-o"];
  expect((await first).agents.map(({ engine }) => engine)).toEqual(engines);
  expect((await catalog.refresh()).agents.map(({ engine }) => engine)).toEqual(engines);
  expect(find.mock.calls.flat()).not.toContain("gemini");
  expect(find.mock.calls.flat()).not.toContain("opencode");
  await expect(catalog.install("acp-opencode")).rejects.toThrow("精选");
  await expect(catalog.install("acp-gemini")).rejects.toThrow("精选");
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
  const { catalog, install } = await fixture(["codex", "codefree-o"]);
  const page = await catalog.list();
  expect(page.agents.find((a) => a.engine === "codex")?.installed).toBe(true);
  expect(page.agents.find((a) => a.engine === "acp-codefree-o")?.installed).toBe(true);
  expect(page.agents.find((a) => a.engine === "claude")?.installed).toBe(false);
  expect(install).toHaveBeenCalledTimes(2);
  expect(await catalog.runtimeVersion("codex")).toBe(registry.get("codex")?.version);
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
test.each([...registry.keys()])(
  "%s 首次安装和重装均使用发布快照，不请求在线目录",
  async (engine) => {
    const { catalog, install } = await fixture();
    await catalog.install(engine);
    await catalog.remove(engine);
    await catalog.install(engine);
    expect(install.mock.calls.map(([entry]) => entry)).toEqual([
      registry.get(engine),
      registry.get(engine),
    ]);
    expect(await catalog.runtimeVersion(engine)).toBe(registry.get(engine)?.version);
    expect(fetch).not.toHaveBeenCalled();
  },
);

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
test("只有旧 Antigravity 可执行文件时提示重装，禁止启动旧适配器", async () => {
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
  await expect(catalog.command(engine)).rejects.toThrow("重新安装 Antigravity");
  install.mockResolvedValue({ command: join(path, "agy.exe"), args: ["acp"] });
  await catalog.remove(engine);
  await catalog.install(engine);
  expect(await catalog.command(engine, true)).toMatchObject({
    command: join(path, "agy.exe"),
    args: ["acp"],
  });
});
test("本机只有 CodeFree O CLI 时安装独立 ACP 包", async () => {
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
    command: "/runtime/node",
    args: ["/agent/index.js"],
  });
  expect(install.mock.calls[0]?.[0].distribution.npx?.package).toBe(
    `@bryanhu/codefree-o-acp@${codefreeAgent.version}`,
  );
});
test("旧托管 CLI 版本更高仍迁移一次，保留私有环境并使用配套 CLI", async () => {
  const { catalog, path, install } = await fixture();
  const engine = "acp-codefree-o";
  await writeFile(
    join(path, engine + ".json"),
    JSON.stringify({
      engine,
      name: "CodeFree O",
      command: "/old/codefree-o.exe",
      args: ["serve"],
      enabled: true,
      env: { EXTRA: "keep" },
      managed: { version: "1.13.0", revision: "revision-00000000-0000-4000-8000-000000000001" },
    }),
  );
  const results = await Promise.all([catalog.command(engine), catalog.command(engine)]);
  expect(install).toHaveBeenCalledOnce();
  expect(results[0]).toEqual({
    command: "/runtime/node",
    args: ["/agent/index.js"],
    env: { EXTRA: "keep" },
  });
  expect(results[1]).toEqual(results[0]);
  expect(await catalog.runtimeVersion(engine)).toBe(registry.get(engine)?.version);
});
test("启用旧 CodeFree O 时先迁移再验证连接，失败仍可重试", async () => {
  const { path, install } = await fixture();
  const native = join(path, "codefree-o.exe");
  await writeFile(native, "");
  const catalog: AcpAgentCatalog = new AcpAgentCatalog(path, {
    install,
    find: () => Promise.resolve(undefined),
    connected: async (engine) => (await catalog.command(engine, true)).command === "/runtime/node",
  });
  await catalog.configure({
    engine: "acp-codefree-o",
    name: "CodeFree O",
    command: native,
    args: ["acp"],
    enabled: true,
  });
  install.mockRejectedValueOnce(new Error("offline"));
  await expect(enable(catalog, "acp-codefree-o")).rejects.toThrow("offline");
  await enable(catalog, "acp-codefree-o");
  expect(await catalog.command("acp-codefree-o")).toMatchObject({
    command: "/runtime/node",
    args: ["/agent/index.js"],
    env: { CODEFREE_O_PATH: native },
  });
});
test.each([
  ["codex", "CODEX_PATH"],
  ["claude", "CLAUDE_CODE_EXECUTABLE"],
  ["acp-codefree-o", "CODEFREE_O_PATH"],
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
  await Promise.all([catalog.install("acp-codefree-o"), catalog.install("acp-codefree-o")]);
  expect(install).toHaveBeenCalledTimes(1);
  const next = new AcpAgentCatalog(path, { find: () => Promise.resolve(undefined), install });
  expect(
    (await next.list(false)).agents.find((agent) => agent.engine === "acp-codefree-o")?.command,
  ).toBe("/runtime/node");
});
test("安装失败保持未安装并允许重试", async () => {
  const { catalog, install } = await fixture();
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
  const engine = "acp-codefree-o" as const;
  await catalog.install(engine);
  await catalog.install(engine);
  const command = await catalog.command(engine, true);
  const registration = { ...command, engine, name: "CodeFree O", enabled: true };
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
  found.push("codefree-o");
  expect((await catalog.refresh()).agents.find((a) => a.engine === "acp-codefree-o")?.enabled).toBe(
    false,
  );
  await catalog.configure({
    engine: "acp-codefree-o",
    name: "我的 CodeFree O",
    command: "/custom/codefree-o",
    args: ["--acp"],
    env: { KEY: "private" },
    enabled: false,
  });
  const page = await catalog.refresh();
  expect(page.agents.find((a) => a.engine === "acp-codefree-o")).toMatchObject({
    enabled: false,
    name: "我的 CodeFree O",
    command: "/custom/codefree-o",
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

test("旧宿主不降级另一宿主安装的新版", async () => {
  const { catalog, install, path } = await fixture();
  await catalog.install("codex");
  await enable(catalog, "codex");
  await setInstalledVersion(path, "codex", "9999.0.0");
  await catalog.command("codex");
  expect(install).toHaveBeenCalledOnce();
  expect(await catalog.runtimeVersion("codex")).toBe("9999.0.0");
});

async function setInstalledVersion(path: string, engine: string, version: string) {
  const file = join(path, `${engine}.json`);
  const record = JSON.parse(await readFile(file, "utf8")) as { managed: { version: string } };
  record.managed.version = version;
  await writeFile(file, JSON.stringify(record));
}

test("后台下载不阻塞会话，刷新不切换，只有整个程序重启才切换", async () => {
  const { path } = await fixture();
  const started = Promise.withResolvers<undefined>();
  const finish = Promise.withResolvers<undefined>();
  let version = 0;
  const dependencies = {
    connected: () => Promise.resolve(true),
    find: () => Promise.resolve(undefined),
    install: async (_entry: RegistryAgent, directory: string) => {
      await mkdir(directory, { recursive: true });
      if (++version === 2) {
        started.resolve(undefined);
        await finish.promise;
      }
      const command = join(directory, "agent");
      await writeFile(command, String(version));
      return { command, args: [] };
    },
  };
  const first = new AcpAgentCatalog(path, dependencies);
  await first.install("claude");
  await enable(first, "claude");
  const old = await first.command("claude");
  await setInstalledVersion(path, "claude", "0.1.0");
  const appStart = Date.now() - 1000;
  const download = first.start(appStart);
  await started.promise;
  try {
    expect(await first.command("claude")).toEqual(old);
    expect(await first.runtimeVersion("claude")).toBe("0.1.0");
    await first.configure({ ...old, engine: "claude", name: "我的 Claude", enabled: true });
  } finally {
    finish.resolve(undefined);
  }
  await download;
  await first.refresh();
  expect(await first.command("claude")).toEqual(old);
  const next = new AcpAgentCatalog(path, dependencies);
  // 子进程在同一次应用运行期间崩溃重建，不能提前切换或再次下载。
  const rebuilt = new AcpAgentCatalog(path, dependencies);
  await rebuilt.start(appStart);
  expect(await rebuilt.command("claude")).toEqual(old);
  await next.start(Date.now() + 1000);
  const current = await next.command("claude");
  expect(await readFile(current.command, "utf8")).toBe("2");
  expect((await next.list(false)).agents.find((a) => a.engine === "claude")).toMatchObject({
    name: "我的 Claude",
    installedVersion: registry.get("claude")?.version,
    enabled: true,
  });
  expect(await first.command("claude")).toEqual(old);
  expect(await first.runtimeVersion("claude")).toBe("0.1.0");
  expect(await readFile(old.command, "utf8")).toBe("1");
  expect(version).toBe(2);
  // 已预下载的文件如果在重启前被移除，仍从完整的原版本启动，补齐后留待下次切换。
  await rm(current.command);
  const recovering = new AcpAgentCatalog(path, dependencies);
  await recovering.start(Date.now() + 1000);
  expect(await recovering.command("claude")).toEqual(old);
  const recovered = new AcpAgentCatalog(path, dependencies);
  await recovered.start(Date.now() + 2000);
  expect(await readFile((await recovered.command("claude")).command, "utf8")).toBe("3");
  await next.remove("claude");
  await expect(first.command("claude")).rejects.toThrow("安装并启用");
  await expect(readFile(old.command)).rejects.toMatchObject({ code: "ENOENT" });
});

test("退出时取消预下载，未完成的版本不能在重启时被选中", async () => {
  const { path, catalog } = await fixture();
  await catalog.install("claude");
  await enable(catalog, "claude");
  await setInstalledVersion(path, "claude", "0.1.0");
  const started = Promise.withResolvers<undefined>();
  const running = new AcpAgentCatalog(path, {
    install: (_entry, _dir, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("cancelled"));
          },
          { once: true },
        );
        started.resolve(undefined);
      }),
  });
  void running.start();
  await started.promise;
  await running.close();
  const retry = vi.fn(() => Promise.reject(new Error("offline")));
  const next = new AcpAgentCatalog(path, { install: retry });
  await next.start(Date.now() + 1000);
  expect(retry).toHaveBeenCalledOnce();
  expect(await next.runtimeVersion("claude")).toBe("0.1.0");
});

test("后台下载失败不影响启动和使用，停用或移除后不再下载", async () => {
  const { path, catalog, install } = await fixture();
  await catalog.install("codex");
  await enable(catalog, "codex");
  await setInstalledVersion(path, "codex", "1.0.0");
  install.mockRejectedValueOnce(new Error("offline"));
  await catalog.start();
  const old = await catalog.command("codex");
  expect(await catalog.runtimeVersion("codex")).toBe("1.0.0");
  await catalog.configure({ ...old, engine: "codex", name: "Codex", enabled: false });
  await new AcpAgentCatalog(path, { install }).start();
  await catalog.remove("codex");
  await new AcpAgentCatalog(path, { install }).start();
  expect(install).toHaveBeenCalledTimes(2);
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
      registry.get("codex"),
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
    find: (name) => Promise.resolve(name === "codefree-o" ? native : undefined),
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
  await catalog.remove("acp-codefree-o");
  await expect(readFile(command)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(native, "utf8")).toBe("keep");
  const restarted = new AcpAgentCatalog(path, {
    find: (name) => Promise.resolve(name === "codefree-o" ? native : undefined),
  });
  expect((await restarted.refresh()).agents.filter((a) => a.installed)).toEqual([]);
  await expect(restarted.command("acp-codefree-o")).rejects.toThrow("安装并启用");
  await catalog.install("acp-codefree-o");
  expect((await catalog.command("acp-codefree-o", true)).command).not.toBe(native);
});

test("停用后重新扫描和读取目录都不探测本机 CLI", async () => {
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
  await catalog.list(false);
  await catalog.runtimeVersion(engine);
  await expect(catalog.command(engine, true)).rejects.toThrow("启用");
  expect(version).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalledWith("agy");
  expect(find).not.toHaveBeenCalledWith("antigravity");
  expect(fetch).not.toHaveBeenCalled();
});
