import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { applicationPreferencesFromLegacy, type LocalCatalogStore } from "@codexly/core";
import { AcpRuntime } from "./runtime.js";
import { withStorageCatalog } from "./storage-catalog.test-support.js";

vi.mock("node:os", { spy: true });

const start = "<!-- codexly:global-instructions:start -->";
const end = "<!-- codexly:global-instructions:end -->";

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
    const userInstructions = "\uFEFF# 用户指令\r\n外部程序更新  ";
    await writeFile(target, userInstructions);
    await expect(
      runtime.saveAgentInstructions({ content: "当前指令", version: first.version }),
    ).rejects.toThrow("重新确认");
    expect(await readFile(target, "utf8")).toBe(userInstructions);
    const next = await runtime.getAgentInstructionsTargets();
    expect(
      await runtime.saveAgentInstructions({ content: "当前指令", version: next.version }),
    ).toMatchObject({ globalInstructions: "当前指令" });
    const block = [start, "当前指令", end, ""].join("\n");
    const codexBlock = [start, "当前指令", end, ""].join("\r\n");
    const codexContent = userInstructions + "\r\n\r\n" + codexBlock;
    expect(await readFile(codexFile, "utf8")).toBe(codexContent);
    expect(await readFile(claudeFile, "utf8")).toBe(block);
    expect(await readFile(antigravityFile, "utf8")).toBe(block);
    const codefreePrefix = codefreeExists ? "CodeFree O 旧内容\n\n" : "";
    expect(await readFile(codefreeFile, "utf8")).toBe(codefreePrefix + block);
    expect(await readFile(openCodeFile, "utf8")).toBe(block);

    const failure = await runtime.getAgentInstructionsTargets();
    const patch = catalog.getMockImplementation();
    catalog.mockImplementation((operation) =>
      operation === "app.preferences.read"
        ? Promise.resolve(saved)
        : Promise.reject(new Error("数据库失败")),
    );
    await expect(
      runtime.saveAgentInstructions({ content: "", version: failure.version }),
    ).rejects.toThrow("数据库失败");
    expect(await readFile(target, "utf8")).toBe(codexContent);
    expect(await readFile(claudeFile, "utf8")).toBe(block);
    expect(await readFile(antigravityFile, "utf8")).toBe(block);
    expect(await readFile(codefreeFile, "utf8")).toBe(codefreePrefix + block);
    expect(await readFile(openCodeFile, "utf8")).toBe(block);
    if (!patch) throw new Error("缺少偏好写入实现");
    catalog.mockImplementation(patch);

    const override = join(codex, "AGENTS.override.md");
    const suffix = "用户追加的指令\r\n";
    await writeFile(target, codexContent + suffix);
    await writeFile(override, "用户维护的覆盖指令");
    const update = await runtime.getAgentInstructionsTargets();
    await runtime.saveAgentInstructions({ content: "新版指令\n第二行", version: update.version });
    expect(await readFile(codexFile, "utf8")).toBe(
      userInstructions + "\r\n\r\n" + [start, "新版指令", "第二行", end, ""].join("\r\n") + suffix,
    );
    const clear = await runtime.getAgentInstructionsTargets();
    await runtime.saveAgentInstructions({ content: "", version: clear.version });
    const cleared = userInstructions + "\r\n" + suffix;
    expect(await readFile(target, "utf8")).toBe(cleared);
    expect(await readFile(override, "utf8")).toBe("用户维护的覆盖指令");
    expect(await readFile(claudeFile, "utf8")).toBe("");
    expect(await readFile(codefreeFile, "utf8")).toBe(codefreeExists ? "CodeFree O 旧内容" : "");
    expect((await readdir(codex)).sort()).toEqual(["AGENTS.md", "AGENTS.override.md"]);

    await rm(claude, { recursive: true });
    const before = await stat(target, { bigint: true });
    const clearAgain = await runtime.getAgentInstructionsTargets();
    await runtime.saveAgentInstructions({ content: " \n", version: clearAgain.version });
    await expect(stat(claude)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await stat(target, { bigint: true })).toMatchObject({
      ino: before.ino,
      mtimeNs: before.mtimeNs,
    });

    // 孤立标记无法证明托管区块的边界，整批同步应保留原文件。
    await writeFile(override, [start, "用户维护的覆盖指令"].join("\n"));
    const malformed = await runtime.getAgentInstructionsTargets();
    await expect(
      runtime.saveAgentInstructions({ content: "", version: malformed.version }),
    ).rejects.toThrow("标记不完整或重复");
    expect(await readFile(override, "utf8")).toBe([start, "用户维护的覆盖指令"].join("\n"));
    expect(await readFile(target, "utf8")).toBe(cleared);
  } finally {
    home.mockRestore();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
