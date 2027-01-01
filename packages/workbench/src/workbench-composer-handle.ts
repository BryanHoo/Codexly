import type { WorkbenchComposerHandle } from "./workbench-composer-contracts.js";
import type { createComposerSubmission } from "./workbench-composer-submission.js";

export function createComposerHandle({
  buildPlanPrompt,
  clearMode,
  disabled,
  submitPrompt,
  submitCurrent,
  ...actions
}: Readonly<
  Omit<WorkbenchComposerHandle, "buildPlan"> & {
    disabled: boolean;
    buildPlanPrompt: string;
    clearMode: () => void;
    submitPrompt: ReturnType<typeof createComposerSubmission>;
  }
>): WorkbenchComposerHandle {
  // 外部写锁同时约束快捷键和父组件的命令式操作，保留草稿变更检查。
  if (disabled)
    return {
      ...actions,
      editMessage: () => undefined,
      referenceProjectPath: () => undefined,
      buildPlan: () => Promise.resolve(false),
      submitCurrent: () => Promise.resolve(false),
    };
  return {
    ...actions,
    buildPlan: () => {
      clearMode();
      return submitPrompt({ files: [], text: buildPlanPrompt }, [], {
        composerMode: null,
        forceAction: "start",
      });
    },
    submitCurrent,
  };
}
