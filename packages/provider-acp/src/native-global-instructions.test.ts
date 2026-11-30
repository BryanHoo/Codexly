import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { applicationPreferencesFromLegacy, type LocalCatalogStore } from "@codexly/core";
import { AcpRuntime } from "./runtime.js";
import { withStorageCatalog } from "./storage-catalog.test-support.js";

vi.mock("node:os", { spy: true });

it.each(["默认目录", "替代用户目录", "显式配置目录"])("在%s下确认并同步原生指令", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "acp-instructions-"));
  const codex = join(root, "codex");
  const claude = join(root, "claude");
  const codexFile = join(codex, "AGENTS.md");
  const target = process.platform === "win32" ? codexFile : join(root, "actual.md");
  const claudeFile = join(claude, "CLAUDE.md");
  const antigravityFile = join(root, ".gemini", "GEMINI.md");
  const codefreeHome = mode === "默认目录" ? root : join(root, "codefree-home");
  const codefreeConfig =
    mode === "显式配置目录"
      ? join(root, "codefree-config")
      : join(codefreeHome, ".codefree-o", ".config");
  const codefreeFile = join(codefreeConfig, "AGENTS.md");
  const codefreeExists = mode === "默认目录";
  const codefreeEnv: Record<string, string> = {};
  if (mode !== "默认目录") codefreeEnv["OPENCODE_TEST_HOME"] = codefreeHome;
  if (mode === "显式配置目录") codefreeEnv["OPENCODE_CONFIG_DIR"] = codefreeConfig;
  const xdgConfig = mode === "默认目录" ? undefined : join(root, "xdg-config");
  const openCodeConfig = mode === "显式配置目录" ? join(root, "opencode-config") : undefined;
  const openCodeFile = join(
    openCodeConfig ?? join(xdgConfig ?? join(root, ".config"), "opencode"),
    "AGENTS.md",
  );
  const initial = applicationPreferencesFromLegacy(undefined);
  let saved = initial;
  const catalog = vi.fn((operation: string, payload: { changes?: Partial<typeof initial> }) => {
    if (operation === "app.preferences.read") return Promise.resolve(saved);
    if (operation === "app.preferences.patch") {
      saved = { ...saved, ...payload.changes };
      return Promise.resolve(saved);
    }
    return Promise.reject(new Error(operation));
  });
  const runtime = new AcpRuntime(
    root,
    withStorageCatalog({ catalog } as LocalCatalogStore),
    undefined,
    undefined,
    undefined,
    { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: xdgConfig },
  );
  // 在隔离的用户目录验证原生路径，避免写入测试机器上的全局指令。
  const home = vi.mocked(homedir).mockReturnValue(root);
  try {
    await mkdir(codex);
    await writeFile(target, "旧内容");
    if (target !== codexFile) await symlink(target, codexFile);
    if (codefreeExists) {
      await mkdir(codefreeConfig, { recursive: true });
      await writeFile(codefreeFile, "CodeFree O 旧内容");
    }
    for (const [engine, name] of [
      ["codex", "Codex"],
      ["claude", "Claude"],
      ["acp-antigravity-acp", "Google Antigravity"],
      ["acp-codefree-o", "CodeFree O"],
      ["acp-opencode", "OpenCode"],
    ] as const) {
      const agent = runtime.agents[engine];
      if (!agent) throw new Error(`缺少 ${name} 的 ACP 服务`);
      vi.spyOn(agent, "inspect").mockResolvedValue({
        engine,
        protocolVersion: 1,
        authMethods: [],
        authStatus: { kind: "account", label: name },
      });
      const registration = {
        engine,
        name,
        command: engine === "acp-antigravity-acp" ? "agy" : engine + "-acp",
        args: engine === "acp-antigravity-acp" ? ["acp"] : [],
        enabled: false,
        ...(engine === "acp-codefree-o" ? { env: codefreeEnv } : {}),
        ...(engine === "acp-opencode" && openCodeConfig
          ? { env: { OPENCODE_CONFIG_DIR: openCodeConfig } }
          : {}),
      };
      await runtime.catalog.configure(registration);
      await runtime.catalog.configure({ ...registration, enabled: true });
    }
    const first = await runtime.getAgentInstructionsTargets();
    expect(first.unsupported).toEqual([]);
    expect(first.files).toEqual(
      [
        { agents: ["Codex"], path: await realpath(target), exists: true },
        {
          agents: ["Claude"],
          path: join(await realpath(root), "claude", "CLAUDE.md"),
          exists: false,
        },
        {
          agents: ["Google Antigravity"],
          path: join(await realpath(root), ".gemini", "GEMINI.md"),
          exists: false,
        },
        {
          agents: ["CodeFree O"],
          path: join(await realpath(root), relative(root, codefreeFile)),
          exists: codefreeExists,
        },
        {
          agents: ["OpenCode"],
          path: join(await realpath(root), relative(root, openCodeFile)),
          exists: false,
        },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
    expect(await readFile(target, "utf8")).toBe("旧内容");
    if (codefreeExists) expect(await readFile(codefreeFile, "utf8")).toBe("CodeFree O 旧内容");
    await writeFile(target, "外部程序更新");
    await expect(
      runtime.saveAgentInstructions({ content: "当前指令", version: first.version }),
    ).rejects.toThrow("重新确认");
    expect(await readFile(target, "utf8")).toBe("外部程序更新");
    const next = await runtime.getAgentInstructionsTargets();
    expect(
      await runtime.saveAgentInstructions({ content: "当前指令", version: next.version }),
    ).toMatchObject({ globalInstructions: "当前指令" });
    expect(await readFile(join(codex, "AGENTS.md"), "utf8")).toBe("当前指令");
    expect(await readFile(claudeFile, "utf8")).toBe("当前指令");
    expect(await readFile(antigravityFile, "utf8")).toBe("当前指令");
    expect(await readFile(codefreeFile, "utf8")).toBe("当前指令");
    expect(await readFile(openCodeFile, "utf8")).toBe("当前指令");

    const failure = await runtime.getAgentInstructionsTargets();
    catalog.mockImplementation((operation) =>
      operation === "app.preferences.read"
        ? Promise.resolve(saved)
        : Promise.reject(new Error("数据库失败")),
    );
    await expect(
      runtime.saveAgentInstructions({ content: "", version: failure.version }),
    ).rejects.toThrow("数据库失败");
    expect(await readFile(target, "utf8")).toBe("当前指令");
    expect(await readFile(claudeFile, "utf8")).toBe("当前指令");
    expect(await readFile(antigravityFile, "utf8")).toBe("当前指令");
    expect(await readFile(codefreeFile, "utf8")).toBe("当前指令");
    expect(await readFile(openCodeFile, "utf8")).toBe("当前指令");
  } finally {
    home.mockRestore();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
