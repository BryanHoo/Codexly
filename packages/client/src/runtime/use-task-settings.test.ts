import { expect, test, vi } from "vitest";
import { taskSettingsMutationOptions } from "./use-task-settings.js";
import type { CodexlyClient } from "../http-client.js";

test("审批策略与默认设置一次提交到同一任务，快速选择在任务作用域内串行", () => {
  const settings = {
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    model: "gpt-6-astra",
    reasoningEffort: "high",
    sandboxMode: "workspace-write",
  } as const;
  const updateTaskSettingsAndDefaults = vi.fn<CodexlyClient["updateTaskSettingsAndDefaults"]>();
  const options = taskSettingsMutationOptions("project-a", "task-a", {
    updateTaskSettingsAndDefaults,
  });
  void options.mutationFn({ settings, fastMode: true });
  expect(updateTaskSettingsAndDefaults).toHaveBeenCalledExactlyOnceWith("project-a", "task-a", {
    settings,
    fastMode: true,
  });
  expect(options.scope).toEqual({ id: "task-settings:project-a:task-a" });
});
