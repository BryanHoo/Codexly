import type {
  AgentCapabilities,
  AgentGlobalSettings,
  AgentPromptInput,
  AgentTaskSettings,
  AgentTaskSnapshot,
} from "@codexly/protocol";

import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import type { CodexlyClient } from "@codexly/client";
export {
  applyApprovalMode,
  deriveApprovalMode,
  type ApprovalMode,
} from "@codexly/frontend-core/approval-mode";
export type ComposerState = "failed" | "idle" | "reconnecting" | "running" | "submitting";

export function resolveThreadComposerSettings(
  settings: AgentTaskSettings,
  configuration: AgentTaskSnapshot["threadConfiguration"],
  override?: AgentTaskSettings,
): AgentTaskSettings {
  if (override) return override;
  const model = configuration?.model ?? settings.model;
  const reasoningEffort = configuration?.reasoningEffort ?? settings.reasoningEffort;
  return model === settings.model && reasoningEffort === settings.reasoningEffort
    ? settings
    : { ...settings, model, reasoningEffort };
}

export const LARGE_PASTE_CHARACTER_THRESHOLD = 1_000;
export const PASTED_TEXT_ATTACHMENT_NAME = "Pasted text.txt";

export function resolveComposerPlaceholder(taskId: string | undefined, t: (key: string) => string) {
  return t(taskId === undefined ? "composer.placeholder" : "composer.followUpPlaceholder");
}

export {
  resolveIdempotencyAttempt,
  type IdempotencyAttempt,
} from "@codexly/ui/core/idempotency-attempt";

export function resolveReasoningEffort(
  model:
    | Readonly<{
        defaultReasoningEffort: string;
        supportedReasoningEfforts: readonly Readonly<{ id: string }>[];
      }>
    | undefined,
  requestedEffort: string,
): string | undefined {
  if (model === undefined) {
    return undefined;
  }
  return model.supportedReasoningEfforts.some((option) => option.id === requestedEffort)
    ? requestedEffort
    : model.defaultReasoningEffort;
}

export function deriveComposerActions(
  capabilities: AgentCapabilities | undefined,
  hasTask: boolean,
  acpCanSteer?: boolean,
): Readonly<{ canInterrupt: boolean; canSubmit: boolean; canSteer: boolean }> {
  return {
    canInterrupt: capabilities?.turns.interrupt ?? false,
    canSubmit: capabilities?.turns.start === true && (hasTask || capabilities.tasks.start),
    // ACP 的引导能力由活动会话声明，旧运行时沿用全局能力。
    canSteer:
      hasTask &&
      (capabilities?.runtime === "acp" ? acpCanSteer === true : capabilities?.turns.steer === true),
  };
}

export type ComposerSubmitAction = "blocked" | "interrupt" | "queue" | "start" | "steer";

export function resolveComposerSubmitAction(
  state: ComposerState,
  hasInput: boolean,
  followUpBehavior: AgentGlobalSettings["followUpBehavior"],
  canSteer: boolean,
): ComposerSubmitAction {
  if (state !== "running") {
    return hasInput ? "start" : "blocked";
  }
  if (!hasInput) {
    return "interrupt";
  }
  return followUpBehavior === "queue" ? "queue" : canSteer ? "steer" : "blocked";
}

export function deriveComposerState(
  input: Readonly<{
    activeTurnId: string | undefined;
    connectionState: TaskRuntimeView["connectionState"];
    isSubmitting?: boolean;
    mutationFailed?: boolean;
  }>,
): ComposerState {
  if (input.isSubmitting === true) {
    return "submitting";
  }
  if (
    input.connectionState === "closed" ||
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting"
  ) {
    return "reconnecting";
  }
  if (input.activeTurnId !== undefined) {
    return "running";
  }
  return input.mutationFailed === true ? "failed" : "idle";
}

export { deriveComposerInputAvailability } from "@codexly/frontend-core/engine-composer";

export function resolveActiveTurnId(
  snapshot:
    (Pick<AgentTaskSnapshot, "turns"> & Partial<Pick<AgentTaskSnapshot, "status">>) | undefined,
  submittedTurnId: string | undefined,
): string | undefined {
  const runningTurn = snapshot?.turns.findLast((turn) => turn.status === "running");
  if (runningTurn !== undefined) {
    return runningTurn.id;
  }
  const submittedTurn = snapshot?.turns.find((turn) => turn.id === submittedTurnId);
  return submittedTurn === undefined || submittedTurn.status === "running"
    ? submittedTurnId
    : undefined;
}

export { startPromptTurn, startTaskReview } from "@codexly/frontend-core/task-submission";

export function steerPromptTurn(
  client: Pick<CodexlyClient, "steerTurn">,
  projectId: string,
  taskId: string,
  turnId: string,
  input: AgentPromptInput,
  idempotencyKey: string,
) {
  return client.steerTurn(projectId, taskId, turnId, input, { idempotencyKey });
}
