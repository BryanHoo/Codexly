import { expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliAcpRuntime } from "./cli-acp-runtime.js";
import { SqliteStateRepository } from "@codexly/server";

const instructionSources = ["override", "codex", "claude", "managed"] as const;

it.each(instructionSources)("Web 启动只迁移优先来源 %s", async (source) => {
  const directory = await mkdtemp(join(tmpdir(), "cli-acp-instructions-"));
  const codex = join(directory, "codex-home");
  const claude = join(directory, "claude-home");
  await Promise.all([mkdir(codex), mkdir(claude)]);
  const managed = "Codexly 指令\r\n";
  const codexBody =
    source === "managed"
      ? "# 用户指令\r\n\r\n<!-- codexly:global-instructions:start -->\r\n" +
        managed +
        "\r\n<!-- codexly:global-instructions:end -->\r\n用户追加的指令"
      : "# Codex 旧指令\r\n  " + "保留".repeat(5000);
  const override = "Codex 临时覆盖\n";
  const claudeBody = "Claude 旧指令\n";
  const codexFile = join(codex, "AGENTS.md");
  const claudeFile = join(claude, "CLAUDE.md");
  await Promise.all([
    writeFile(codexFile, source === "claude" ? "  \n" : codexBody),
    writeFile(join(codex, "AGENTS.override.md"), source === "override" ? override : ""),
    writeFile(claudeFile, claudeBody),
  ]);
  const store = await SqliteStateRepository.open(join(directory, "state.sqlite3"));
  const baseline = {
    defaultAgent: "codex",
    defaultModel: null,
    commitMessagePrompt: "",
    taskTitlePrompt: "保留现有偏好",
    promptOptimizationPrompt: "",
    defaultOpenAppId: null,
    followUpBehavior: "queue",
    pet: { enabled: false, selectedPetId: null },
  } as const;
  const start = () =>
    createCliAcpRuntime({
      applicationDirectory: directory,
      store,
      environment: { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude },
    });
  try {
    await store.catalog("app.preferences.patch", {
      baseline,
      changes: { followUpBehavior: "steer" },
    });
    await (await start()).close();
    const migrated = await store.catalog("app.preferences.read", {});
    expect(migrated?.taskTitlePrompt).toBe("保留现有偏好");
    expect(migrated?.followUpBehavior).toBe("steer");
    const expected = { override, codex: codexBody, claude: claudeBody, managed }[source];
    expect(migrated?.globalInstructions).toBe(expected);
    expect(await readFile(codexFile, "utf8")).toBe(source === "claude" ? "  \n" : codexBody);
    expect(await readFile(claudeFile, "utf8")).toBe(claudeBody);

    await writeFile(join(codex, "AGENTS.override.md"), "后续改动");
    await (await start()).close();
    expect((await store.catalog("app.preferences.read", {}))?.globalInstructions).toBe(expected);

    await store.catalog("app.preferences.patch", {
      baseline,
      changes: { globalInstructions: "" },
    });
    await (await start()).close();
    expect((await store.catalog("app.preferences.read", {}))?.globalInstructions).toBe("");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
