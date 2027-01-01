import { expect, test, vi } from "vitest";
import { createComposerHandle } from "@codexly/workbench/workbench-composer-handle";

test("后续建议只填入草稿，不提交回合", () => {
  const insertFollowup = vi.fn();
  const submitPrompt = vi.fn(async () => true);
  const handle = createComposerHandle({
    disabled: false, editMessage: vi.fn(), buildPlanPrompt: "build", clearMode: vi.fn(),
    referenceProjectPath: vi.fn(), submitCurrent: vi.fn(async () => true), submitPrompt, insertFollowup,
  });
  handle.insertFollowup("添加图表");
  expect(insertFollowup).toHaveBeenCalledExactlyOnceWith("添加图表");
  expect(submitPrompt).not.toHaveBeenCalled();
});
