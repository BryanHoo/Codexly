import { isSubmissionOutcomeUnknown } from "@codexly/frontend-core/prompt-delivery";
export {findUnsupportedInputModality} from "@codexly/frontend-core/composer-submission";
import { NativeCommandError } from "../../../platform/tauri/native-client.js";

export function toPromptSubmissionError(error: unknown, t: (key: string) => string): Error {
  if (isSubmissionOutcomeUnknown(error)) return new Error(t("composer.submissionOutcomeUnknown"));
  if (error instanceof NativeCommandError) {
    const key = ({
      CODEX_THREAD_BUSY: "composer.threadBusy",
      GOAL_OBJECTIVE_REQUIRED: "composer.goalObjectiveRequired",
      GOAL_OBJECTIVE_TOO_LONG: "composer.goalObjectiveTooLong",
      GOAL_STRUCTURED_INPUT_UNSUPPORTED: "composer.goalStructuredInputUnsupported",
    } as Readonly<Record<string, string>>)[error.code];
    if (key !== undefined) return new NativeCommandError(error.code, t(key), error.rpcCode);
  }
  return error instanceof Error ? error : new Error(t("composer.operationFailed"));
}
