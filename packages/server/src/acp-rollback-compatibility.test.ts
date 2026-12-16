import { readFile } from "node:fs/promises";
import { Value } from "@sinclair/typebox/value";
import { expect, it } from "vitest";
import { AgentGlobalSettingsSchema, AgentTaskSettingsSchema } from "@codexly/protocol";
import { applicationPreferencesFromLegacy } from "@codexly/core";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";

const contract = JSON.parse(
  await readFile(
    new URL("../../../tests/fixtures/acp-rollback-v0.53.0.json", import.meta.url),
    "utf8",
  ),
) as {
  source: { tag: string; commit: string };
  globalSettings: Record<string, unknown>;
  taskSettings: Record<string, unknown>;
};

it("旧配置契约固定为实际发布版本，ACP 不得把新字段或枚举加入旧记录", () => {
  expect(contract.source).toEqual({
    tag: "v0.53.0",
    commit: "4f6596e2691c30ffedde8c7a913ad073c23b259b",
  });
  // JSON 化只去掉 TypeBox 的运行时符号；冻结数据直接提取自旧 tag，不能改用当前 Schema。
  expect(JSON.parse(JSON.stringify(AgentGlobalSettingsSchema))).toEqual(contract.globalSettings);
  expect(JSON.parse(JSON.stringify(AgentTaskSettingsSchema))).toEqual(contract.taskSettings);
});

it("新版设置仓储往返后，v0.53.0 的严格读取契约仍接受原设置", async () => {
  const repository = await openRepository(await createWorkspace());
  const task = {
    approvalPolicy: "on-request" as const,
    approvalsReviewer: "user" as const,
    model: "legacy-model",
    reasoningEffort: "high",
    sandboxMode: "workspace-write" as const,
  };
  const global = {
    ...task,
    defaultModel: "legacy-generation",
    commitMessagePrompt: "旧提交规则",
    modelContextWindow: null,
    defaultOpenAppId: null,
    fastMode: false,
    followUpBehavior: "queue" as const,
    pet: { enabled: false, selectedPetId: "codex" },
  };
  await repository.writeGlobalSettings(global);
  await repository.writeTaskSettings("temporary", "legacy-task", task);
  await repository.catalog("app.preferences.patch", {
    baseline: applicationPreferencesFromLegacy(global),
    changes: { defaultAgent: "claude", defaultModel: "raw/acp/model".repeat(1000) },
  });
  await repository.catalog("app.preferences.patch", {
    baseline: applicationPreferencesFromLegacy(global),
    changes: { defaultAgent: "codex", defaultModel: null },
  });
  // 新版真实写入原始 ACP 计划配置后，再让冻结的旧读取器校验原设置。
  // 上一项对冻结的两份 JSON Schema 逐字段比对；直接校验对象，避免 HTTP 解析器裁剪未知字段。
  expect(Value.Check(AgentGlobalSettingsSchema, await repository.readGlobalSettings())).toBe(true);
  expect(
    Value.Check(
      AgentTaskSettingsSchema,
      await repository.readTaskSettings("temporary", "legacy-task"),
    ),
  ).toBe(true);
  expect(
    Value.Check(AgentGlobalSettingsSchema, {
      ...global,
      acpConfigOptions: [{ id: "mode", type: "boolean", currentValue: false }],
    }),
  ).toBe(false);
  expect(Value.Check(AgentTaskSettingsSchema, { ...task, sandboxMode: "agent-defined-mode" })).toBe(
    false,
  );
});
