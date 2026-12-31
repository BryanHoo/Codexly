import type { WorkbenchComposerHandle } from "@codexly/workbench/workbench-composer-contracts";
import type { createComposerSubmission } from "@codexly/workbench/workbench-composer-submission";

export function createComposerHandle({
  editMessage = () => undefined, buildPlanPrompt, clearMode, disabled = false, referenceProjectPath, submitCurrent, submitPrompt, insertFollowup = () => undefined,
}: Readonly<{
  editMessage?: WorkbenchComposerHandle["editMessage"];
  disabled?: boolean;
  buildPlanPrompt: string;
  clearMode: () => void;
  referenceProjectPath: WorkbenchComposerHandle["referenceProjectPath"];
  submitCurrent: WorkbenchComposerHandle["submitCurrent"];
  insertFollowup?: WorkbenchComposerHandle["insertFollowup"];
  submitPrompt: ReturnType<typeof createComposerSubmission>;
}>): WorkbenchComposerHandle {
  if (disabled) return {
    editMessage: () => undefined,
    insertFollowup,
    buildPlan: async () => false,
    referenceProjectPath: () => undefined, submitCurrent: async () => false,
  };
  return {
    editMessage,
    insertFollowup,
    buildPlan: () => {
      clearMode();
      return submitPrompt({ files: [], text: buildPlanPrompt }, [], {
        composerMode: null, forceAction: "start",
      });
    },
    referenceProjectPath,
    submitCurrent,
  };
}
