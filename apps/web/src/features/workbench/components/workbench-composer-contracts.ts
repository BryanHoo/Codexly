import type { ApplicationPreferences } from "@codexly/protocol/application-preferences";
import type { AcpPromptStopAttempt } from "@codexly/ui/core/acp-prompt-stop";
import type { AcpPlanPromptProps } from "@codexly/ui/core/acp-plan-contract";
import type { AcpConfigOption } from "@codexly/protocol";
import type { EditableUserMessage } from "@codexly/frontend-core/message-edit-draft";
import type { QuotaClient } from "@codexly/ui/core/agent-quota-control";
import type { ComposerWorkspace } from "@codexly/ui/core/composer-workspace";
import type {
  AgentAttachment,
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
import {
  buildProjectAttachmentUrl,
  buildTaskAttachmentUrl,
  type CodexlyClient,
} from "@codexly/client";
import type { Ref, ReactNode } from "react";
import type { AcpSessionClient } from "@codexly/ui/core/use-acp-session";
import type { AcpDraftClient } from "@codexly/ui/core/use-acp-draft";
import type { SubmitTaskResponse } from "@codexly/protocol";
import type { AcpAvailableCommand, AgentCommand, AgentEngine } from "@codexly/protocol";

import type {
  BrowserPromptInputAttachment,
  PromptInputAttachment,
} from "../../../shared/components/agent/prompt-input.js";
import type { TaskRuntimeView } from "../../conversation/runtime/use-task-runtime.js";
import type { ComposerDraft } from "../composer-draft-context.js";
import type { CodexlyMutationClient } from "../../projects/project-queries.js";
import type { PendingPrompt } from "./pending-prompt.js";
import type {
  CodexlyGitMutationClient,
  CodexlyProjectFileSearchClient,
} from "../../projects/project-query-contracts.js";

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
  client: QuotaClient & {
    getApplicationPreferences?: (options?: {
      signal?: AbortSignal;
    }) => Promise<ApplicationPreferences>;
    optimizePrompt?: (
      projectId: string,
      text: string,
      options?: Readonly<{ signal?: AbortSignal }>,
    ) => Promise<{ text: string }>;
  } & Partial<AcpSessionClient & AcpDraftClient> &
    Partial<Pick<CodexlyClient, "readTask">> &
    Partial<Pick<CodexlyClient, "stopAcpSubmission">> &
    CodexlyMutationClient &
    Pick<
      CodexlyGitMutationClient,
      | "createProjectBranch"
      | "createProjectWorktree"
      | "createTaskWorktree"
      | "listProjectWorktrees"
      | "switchProjectBranch"
      | "switchProjectWorktree"
    > &
    CodexlyProjectFileSearchClient &
    ComposerWorkspace["client"];
  fastModeAvailable: boolean;
  fastModeDefault: boolean;
  followUpBehavior: AgentGlobalSettings["followUpBehavior"];
  composerDraftId?: string;
  initialEngine?: "codex" | "claude";
  initialDraft?: ComposerDraft;
  captureSubmitVisible?: boolean;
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
  onRequestNotificationPermission: () => void;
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

export async function resolvePromptAttachment(
  attachment: PromptInputAttachment,
  uploadBrowserAttachment: (attachment: BrowserPromptInputAttachment) => Promise<AgentAttachment>,
): Promise<AgentAttachment> {
  if (attachment.source === "host") {
    return attachment.attachment;
  }
  return uploadBrowserAttachment(attachment);
}

export async function persistPromptAttachments(
  projectId: string,
  attachments: readonly PromptInputAttachment[],
  uploadBrowserAttachment: (attachment: BrowserPromptInputAttachment) => Promise<AgentAttachment>,
): Promise<readonly PromptInputAttachment[]> {
  const persisted = new Array<PromptInputAttachment>(attachments.length);
  let nextIndex = 0;
  const persistNext = async (): Promise<void> => {
    while (nextIndex < attachments.length) {
      // 固定两路并发，避免多个大附件同时占用浏览器内存和网络带宽。
      const index = nextIndex;
      nextIndex += 1;
      const attachment = attachments[index];
      if (attachment === undefined) continue;
      const resolved = await resolvePromptAttachment(attachment, uploadBrowserAttachment);
      persisted[index] = {
        attachment: resolved,
        ...resolved,
        previewUrl:
          resolved.kind === "image" ? buildProjectAttachmentUrl("", projectId, resolved.id) : "",
        source: "host",
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, attachments.length) }, persistNext));
  return persisted;
}

export function createHostedPromptAttachments(
  projectId: string,
  taskId: string,
  resolvedAttachments: readonly AgentAttachment[],
): readonly PromptInputAttachment[] {
  return resolvedAttachments.map((resolved) => ({
    attachment: resolved,
    ...resolved,
    // 附件交给 Turn 后 Project 预览会失效，必须改用已提交附件端点。
    previewUrl:
      resolved.kind === "image" ? buildTaskAttachmentUrl("", projectId, taskId, resolved.id) : "",
    source: "host",
  }));
}
