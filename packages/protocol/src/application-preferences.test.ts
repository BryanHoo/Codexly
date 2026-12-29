import { expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  ApplicationPreferencesPatchSchema,
  isGenerationEnabled,
} from "./application-preferences.js";

it("旧偏好缺少开关时沿用生成默认值，显式禁用优先", () => {
  expect(isGenerationEnabled(undefined, "autoTaskTitleEnabled")).toBe(true);
  expect(isGenerationEnabled({}, "commitMessageGenerationEnabled")).toBe(true);
  expect(isGenerationEnabled({}, "promptOptimizationEnabled")).toBe(false);
  expect(isGenerationEnabled({ autoTaskTitleEnabled: false }, "autoTaskTitleEnabled")).toBe(false);
});

it("应用偏好保留原始模型和 null，拒绝缺失宠物身份、未知字段及未配对修改", () => {
  for (const value of [
    { defaultAgent: "acp-fixture", defaultModel: "raw/model" },
    { defaultAgent: "codex", defaultModel: null },
    { pet: { enabled: false, selectedPetId: null } },
  ])
    expect(Value.Check(ApplicationPreferencesPatchSchema, value)).toBe(true);
  for (const value of [
    {},
    { defaultModel: "x" },
    { defaultAgent: "acp-fixture" },
    { model: "x" },
    { pet: { enabled: true, selectedPetId: null } },
  ])
    expect(Value.Check(ApplicationPreferencesPatchSchema, value)).toBe(false);
});
it("原生已有 iTerm2 偏好可以在共享私有记录保留", () => {
  expect(Value.Check(ApplicationPreferencesPatchSchema, { defaultOpenAppId: "iterm2" })).toBe(true);
});
