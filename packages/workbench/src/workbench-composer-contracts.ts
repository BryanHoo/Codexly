import type { QuestionClient } from "@codexly/ui/core/use-async-questions";
import type { ApplicationPreferences } from "@codexly/protocol/application-preferences";
import type { AcpPromptStopAttempt } from "@codexly/ui/core/acp-prompt-stop";
import type { AcpPlanPromptProps } from "@codexly/ui/core/acp-plan-contract";
import type { AcpConfigOption } from "@codexly/protocol";
import type { EditableUserMessage } from "@codexly/frontend-core/message-edit-draft";
import type { QuotaClient } from "@codexly/ui/core/agent-quota-control";
import type { ComposerWorkspace } from "@codexly/ui/core/composer-workspace";
import type {
  AgentCapabilities,
  AgentGlobalSettings,
  AgentMessageAttachment,
  AgentModel,
  AgentPromptInput,
  AgentSkill,
  AgentTask,
  AgentTaskSettings,
  AgentTaskSnapshotResponse,
  AgentTurn,
  AgentTurnOptions,
  EventCheckpoint,
  ProjectGitStatus,
  ProjectFileSearchEntry,
  ProjectRoot,
} from "@codexly/protocol";
import type { CodexlyClient } from "@codexly/client";
import type { NativeAttachmentDrop } from "@codexly/ui/agent/prompt-input";
import type { PromptInputAttachment } from "@codexly/ui/agent/prompt-input-context";
import type { AcpProfileClient } from "@codexly/ui/core/acp-fast-mode-gate";
import type { ComponentType, Ref, ReactNode } from "react";
import type { AcpSessionClient } from "@codexly/ui/core/use-acp-session";
import type { AcpDraftClient } from "@codexly/ui/core/use-acp-draft";
import type { SubmitTaskResponse } from "@codexly/protocol";
import type { AcpAvailableCommand, AgentCommand, AgentEngine } from "@codexly/protocol";

import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import type { ComposerDraft, ProjectTodoStore } from "@codexly/ui/core/project-todo-store";
export type PendingPrompt = Readonly<{
  files: readonly PromptInputAttachment[];
  skills: readonly AgentSkill[];
  text: string;
}>;

export type PromptCommandAction =
  "saved-prompt" | "native" | "compact" | "fork" | "goal" | "initialize" | "plan" | "review";

export type ComposerMode = "goal" | "plan";

export function createComposerTurnOptions(
  settings: AgentTaskSettings,
  model: string,
  reasoningEffort: string | undefined,
  mode: ComposerMode | undefined,
  fastMode: boolean,
): AgentTurnOptions {
  return {
    ...settings,
    ...(mode === "plan" ? { collaborationMode: "plan" as const } : {}),
    ...(mode === "goal" ? { goalMode: true as const } : {}),
    ...(fastMode ? { fastMode: true as const } : {}),
    model,
    reasoningEffort: reasoningEffort ?? settings.reasoningEffort,
  };
}

export type WorkbenchComposerHandle = Readonly<{
  buildPlan: () => Promise<boolean>;
  insertFollowup: (prompt: string) => void;
  editMessage: (message: EditableUserMessage) => void;
  referenceProjectPath: (file: ProjectFileSearchEntry) => void;
  submitCurrent: () => Promise<boolean>;
  hasDraftChanges?: () => boolean;
}>;

export type WorkbenchComposerProps = Readonly<{
  nativeDrop?: NativeAttachmentDrop;
  terminal?: Readonly<{ Footer: ComponentType<{ children: ReactNode }>; trigger: ReactNode }>;
  showDeploymentHostAttachments?: boolean;
  acp?: Readonly<{
    engine?: AgentEngine;
    availableCommands?: readonly AcpAvailableCommand[];
    configOptions?: readonly AcpConfigOption[];
    controls: ReactNode;
    leadingControls?: ReactNode;
    quotaControl?: ReactNode;
    trailingControls?: ReactNode;
    isBusy: boolean;
    capture?: (
      input: AgentPromptInput,
      attachments: readonly AgentMessageAttachment[],
    ) => Promise<void>;
    captureConfigChanged?: boolean;
    confirmContinuation?: () => Promise<boolean>;
    stop?: ((key: string) => Promise<unknown>) | undefined;
    submit: (
      input: AgentPromptInput,
      key: string,
      stop?: AcpPromptStopAttempt,
    ) => Promise<SubmitTaskResponse & { acpSnapshot?: AgentTaskSnapshotResponse }>;
  }>;
  engineControls?: ReactNode;
  engineCommands?: readonly AgentCommand[];
  composerRef?: Ref<WorkbenchComposerHandle>;
  capabilities: AgentCapabilities | undefined;
  client: QuestionClient &
    QuotaClient & {
      getApplicationPreferences?: (options?: {
        signal?: AbortSignal;
      }) => Promise<ApplicationPreferences>;
      optimizePrompt?: (
        projectId: string,
        text: string,
        options?: Readonly<{ signal?: AbortSignal }>,
      ) => Promise<{ text: string }>;
    } & Partial<AcpSessionClient & AcpDraftClient> &
    AcpProfileClient &
    Partial<Pick<CodexlyClient, "readTask" | "stopAcpSubmission">> &
    Pick<
      CodexlyClient,
      | "submitTask"
      | "addQueuedSubmission"
      | "updateQueuedSubmission"
      | "deleteQueuedSubmission"
      | "listQueuedSubmissions"
      | "startQueuedSubmission"
      | "reorderQueuedSubmissions"
      | "compactTask"
      | "forkTask"
      | "interruptTurn"
      | "uploadAttachment"
      | "listHostFiles"
      | "importHostAttachment"
      | "getProjectAttachmentUrl"
      | "getTaskAttachmentUrl"
      | "startTurn"
      | "steerTurn"
      | "searchProjectFiles"
      | "stopProjectFileSearch"
      | "createProjectBranch"
      | "switchProjectBranch"
    > &
    ComposerWorkspace["client"];
  fastModeAvailable: boolean;
  fastModeDefault: boolean;
  followUpBehavior: AgentGlobalSettings["followUpBehavior"];
  composerDraftId?: string;
  initialEngine?: AgentEngine;
  initialDraft?: ComposerDraft;
  captureSubmitVisible?: boolean;
  captureSubmitLabel?: string;
  footerVisible?: boolean;
  initialTodoId?: string;
  models: readonly AgentModel[];
  modelsError: Error | null;
  modelsPending: boolean;
  onSettingsChange: (
    settings: AgentTaskSettings,
    field: keyof AgentTaskSettings,
    fastMode: boolean,
  ) => Promise<void> | void;
  onFastModeChange: (enabled: boolean, settings: AgentTaskSettings) => Promise<void> | void;
  onRequestNotificationPermission?: () => void;
  onOpenProjectPath: () => void;
  onProjectRootChange: (rootId: string) => void;
  workspace?: ComposerWorkspace;
  onDirectSubmission?: (prompt?: PendingPrompt) => void;
  onSubmissionFailed?: () => void;
  scheduledCapture?: Pick<AcpPlanPromptProps, "initialConfig" | "onCapture">;
  onCaptureSubmission?: (
    input: AgentPromptInput,
    options: AgentTurnOptions,
    messageAttachments: readonly AgentMessageAttachment[],
  ) => Promise<void>;
  onInputStateChange?: (hasInput: boolean) => void;
  onSubmissionStateChange?: (submitting: boolean) => void;
  onTaskCreated?: (task: AgentTask) => void;
  onTurnStarted?: (
    turn: AgentTurn,
    input: AgentPromptInput,
    messageAttachments: readonly AgentMessageAttachment[],
  ) => void;
  onTaskStarted: (
    task: AgentTask,
    turn?: AgentTurn,
    input?: AgentPromptInput,
    settings?: AgentTaskSettings,
    messageAttachments?: readonly AgentMessageAttachment[],
    checkpoint?: EventCheckpoint,
    acpSnapshot?: AgentTaskSnapshotResponse,
  ) => void;
  projectId: string;
  projectName?: string;
  projectPathOpenAvailable?: boolean;
  projectPathOpenDisabled: boolean;
  projectPath: string;
  projectToolsEnabled?: boolean;
  projectRoots: readonly ProjectRoot[];
  selectedProjectRootId: string;
  gitStatus?: ProjectGitStatus;
  runtime?: TaskRuntimeView;
  settings: AgentTaskSettings | undefined;
  skills: readonly AgentSkill[];
  taskId?: string;
}>;

export type ComposerSessionOptions = Readonly<{
  t: (key: string) => string;
  language: string;
  acp?: WorkbenchComposerProps["acp"];
  engineCommands?: WorkbenchComposerProps["engineCommands"];
  capabilities: AgentCapabilities | undefined;
  composerDraftId: string | undefined;
  client: WorkbenchComposerProps["client"];
  editingTodoId: string | undefined;
  gitStatus: ProjectGitStatus | undefined;
  models: readonly AgentModel[];
  initialDraft: ComposerDraft | undefined;
  onSubmissionStateChange: WorkbenchComposerProps["onSubmissionStateChange"];
  projectId: string;
  projectPath: string;
  projectToolsEnabled: boolean;
  projectTodos: ProjectTodoStore;
  runtime: TaskRuntimeView | undefined;
  settings: AgentTaskSettings | undefined;
  skills: readonly AgentSkill[];
  taskId: string | undefined;
}>;

export { resolvePromptAttachment } from "@codexly/ui/core/task-prompt-submission";
