import { hasSubmittedPrompt } from "@codexly/frontend-core/message-identity";
import { useStableCallback } from "@codexly/ui/core/use-stable-callback";
import { MessageEditProvider } from "@codexly/ui/core/message-edit";
import type { EditableUserMessage } from "@codexly/frontend-core/message-edit-draft";
import { PendingRequestDock } from "./pending-request-dock.js";
import type { ComposerWorkspace } from "@codexly/ui/core/composer-workspace";
import { MessageFollowupProvider } from "@codexly/ui/core/message-assistant-directive";
import type {
  AgentCapabilities,
  AgentGlobalSettings,
  AgentMessageAttachment,
  AgentModel,
  AgentPromptInput,
  AgentSkill,
  AgentTask,
  AgentTaskSettings,
  AgentTurn,
  PendingRequest,
  ProjectGitStatus,
  ProjectRoot,
} from "@codexly/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useState, type RefObject } from "react";

import type { MessageFileReference } from "../../../shared/components/agent/message.js";
import {
  mergeSubmittedPromptIntoSnapshot,
  type RuntimeTaskSnapshot,
} from "../../conversation/runtime/task-runtime.js";
import type { TaskRuntimeView } from "../../conversation/runtime/use-task-runtime.js";
import type { AgentFileChange } from "../../diff/file-change.js";
import type { CodexlyWorkbenchClient } from "../../projects/project-queries.js";
import type { PendingRequestResolution } from "./pending-request.js";
import { TaskTimeline } from "./task-timeline.js";
import type { PendingPrompt } from "./pending-prompt.js";
import { WorkbenchComposer, type WorkbenchComposerHandle } from "./workbench-composer.js";
import { useSubmissionStartedAt, type SubmittedPromptState } from "./workbench-shell-runtime.js";

export const ActiveTaskWorkbench = memo(function ActiveTaskWorkbench({
  capabilities,
  client,
  composerRef,
  fallbackSettings,
  fastModeAvailable,
  fastModeDefault,
  followUpBehavior,
  models,
  modelsError,
  modelsPending,
  onRequestNotificationPermission,
  onProjectTaskDefaultsChange,
  onOpenProjectPath,
  onProjectRootChange,
  workspace,
  onTaskStarted,
  projectId,
  projectName,
  projectPath,
  projectPathOpenAvailable,
  projectPathOpenDisabled,
  projectRoots,
  projectToolsEnabled,
  selectedProjectRootId,
  gitStatus,
  runtime,
  skills,
  startingSnapshot,
  startingPrompt,
  taskId,
  onOpenFileDiff,
  onOpenSourceFile,
  onReviewFileChanges,
}: Readonly<{
  capabilities: AgentCapabilities | undefined;
  client: CodexlyWorkbenchClient;
  composerRef: RefObject<WorkbenchComposerHandle | null>;
  fallbackSettings: AgentTaskSettings;
  fastModeAvailable: boolean;
  fastModeDefault: boolean;
  followUpBehavior: AgentGlobalSettings["followUpBehavior"];
  models: readonly AgentModel[];
  modelsError: Error | null;
  modelsPending: boolean;
  onRequestNotificationPermission: () => void;
  onProjectTaskDefaultsChange: (settings: AgentTaskSettings, fastMode: boolean) => Promise<void>;
  onOpenProjectPath: () => void;
  onProjectRootChange: (rootId: string) => void;
  workspace?: ComposerWorkspace;
  onTaskStarted: (
    task: AgentTask,
    turn?: AgentTurn,
    input?: AgentPromptInput,
    settings?: AgentTaskSettings,
    messageAttachments?: readonly AgentMessageAttachment[],
  ) => void;
  projectId: string;
  projectName: string;
  projectPath: string;
  projectPathOpenAvailable: boolean;
  projectPathOpenDisabled: boolean;
  projectRoots: readonly ProjectRoot[];
  projectToolsEnabled: boolean;
  selectedProjectRootId: string;
  gitStatus?: ProjectGitStatus;
  runtime: TaskRuntimeView;
  skills: readonly AgentSkill[];
  startingSnapshot: RuntimeTaskSnapshot | undefined;
  startingPrompt: SubmittedPromptState | undefined;
  taskId: string;
  onOpenFileDiff: (change: AgentFileChange) => void;
  onOpenSourceFile: (reference: MessageFileReference) => void;
  onReviewFileChanges: (changes: readonly AgentFileChange[]) => void;
}>) {
  const queryClient = useQueryClient();
  const taskScope = `${projectId}:${taskId}`;
  const [timelineScrollToBottomSignal, setTimelineScrollToBottomSignal] = useState(0);
  const [pendingPrompt, setPendingPrompt] = useState<PendingPrompt>();
  const {
    beginSubmission,
    getStartedAt: getSubmissionStartedAt,
    handleSubmissionStateChange,
    startedAt: submissionStartedAt,
  } = useSubmissionStartedAt();
  const [submittedPromptState, setSubmittedPromptState] = useState<{
    prompt: SubmittedPromptState | undefined;
    taskScope: string;
  }>(() => ({ prompt: startingPrompt, taskScope }));
  const submittedPrompt =
    submittedPromptState.taskScope === taskScope ? submittedPromptState.prompt : startingPrompt;
  const retainedSubmissionStartedAt = submissionStartedAt ?? submittedPrompt?.submissionStartedAt;
  const retainedSubmissionTurnId =
    submissionStartedAt === undefined ? submittedPrompt?.turn.id : runtime.activeTurnId;
  useEffect(() => {
    const store = runtime.store;
    if (store === undefined || submittedPrompt === undefined) {
      return;
    }
    const state = store.getState();
    if (
      state.checkpoint === null ||
      hasSubmittedPrompt(
        state,
        submittedPrompt.turn.id,
        submittedPrompt.messageAttachments.length > 0,
      )
    )
      return;
    const currentSnapshot = state.reconstructSnapshot();
    if (currentSnapshot === undefined) return;
    const mergedSnapshot = mergeSubmittedPromptIntoSnapshot(currentSnapshot, submittedPrompt.turn, {
      ...submittedPrompt.input,
      messageAttachments: submittedPrompt.messageAttachments,
    });
    if (mergedSnapshot === currentSnapshot) {
      return;
    }
    // Snapshot 尚未包含本次提交时写入归一化 Store，由权威用户 Item 到达后原子接管。
    state.applySubmittedSnapshot({ checkpoint: state.checkpoint, snapshot: mergedSnapshot });
  }, [runtime, submittedPrompt]);
  const settingsMutation = useMutation({
    mutationFn: ({ settings, fastMode }: { settings: AgentTaskSettings; fastMode: boolean }) =>
      client.updateTaskSettingsAndDefaults(projectId, taskId, { settings, fastMode }),
    mutationKey: ["projects", projectId, "tasks", taskId, "settings-and-defaults"] as const,
    meta: { actionNotification: { successMessage: false } },
    // 同一会话按选择顺序发布，避免快速切换 reviewer 时逆序覆盖。
    scope: { id: `task-settings:${taskScope}` },
    onSuccess(response) {
      runtime.store?.getState().setTaskSettings(response.settings);
      queryClient.setQueryData(["projects", projectId, "defaults"], {
        settings: response.defaults,
      });
    },
  });
  const resolvePendingRequest = (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => client.resolvePendingRequest(request, resolution, { idempotencyKey }).then(() => undefined);
  // 历史回合共享操作入口，保持引用稳定以复用已渲染的行，调用时仍读取当前任务。
  const forkTask = useStableCallback(
    async (lastTurnId: string, idempotencyKey: string, lastItemId?: string) => {
      const response = await client.forkTask(
        projectId,
        taskId,
        { lastTurnId, ...(lastItemId === undefined ? {} : { lastItemId }) },
        { idempotencyKey },
      );
      // 复用统一的新任务入口，保证列表缓存先于路由切换更新。
      onTaskStarted(response.task);
    },
  );

  const buildPlan = useStableCallback(
    () => composerRef.current?.buildPlan() ?? Promise.resolve(false),
  );
  const selectFollowup = useStableCallback((prompt: string) =>
    composerRef.current?.insertFollowup(prompt),
  );
  const editMessage = useStableCallback((message: EditableUserMessage) =>
    composerRef.current?.editMessage(message),
  );
  return (
    <MessageEditProvider onEdit={editMessage}>
      <MessageFollowupProvider onSelect={selectFollowup}>
        <TaskTimeline
          pendingRequestsExternal
          onBuildPlan={buildPlan}
          {...(capabilities?.tasks.fork === true ? { onForkTask: forkTask } : {})}
          // Timeline 已携带 Diff 或受控文件引用，普通与临时 Task 共用同一套查看入口。
          onOpenFileDiff={onOpenFileDiff}
          onOpenSourceFile={onOpenSourceFile}
          onReviewFileChanges={onReviewFileChanges}
          onResolvePendingRequest={resolvePendingRequest}
          projectId={projectId}
          projectRootPath={projectPath}
          key={taskScope}
          runtime={runtime}
          {...(pendingPrompt === undefined ? {} : { pendingPrompt })}
          scrollToBottomSignal={timelineScrollToBottomSignal}
          {...(retainedSubmissionStartedAt === undefined
            ? {}
            : { submissionStartedAt: retainedSubmissionStartedAt })}
          {...(retainedSubmissionTurnId === undefined
            ? {}
            : { submissionTurnId: retainedSubmissionTurnId })}
          taskId={taskId}
          {...(startingSnapshot === undefined ? {} : { startingSnapshot })}
        />
        <PendingRequestDock
          key={`requests:${taskScope}`}
          store={runtime.store}
          connected={runtime.connectionState === "connected"}
          onResolve={resolvePendingRequest}
        />
        <WorkbenchComposer
          composerRef={composerRef}
          capabilities={capabilities}
          client={client}
          followUpBehavior={followUpBehavior}
          fastModeAvailable={fastModeAvailable}
          fastModeDefault={fastModeDefault}
          models={models}
          modelsError={modelsError}
          modelsPending={modelsPending || runtime.isPending}
          onDirectSubmission={(prompt) => {
            beginSubmission();
            setPendingPrompt(prompt);
            setTimelineScrollToBottomSignal((current) => current + 1);
          }}
          onSubmissionFailed={() => {
            setPendingPrompt(undefined);
          }}
          onOpenProjectPath={onOpenProjectPath}
          onProjectRootChange={onProjectRootChange}
          {...(workspace === undefined ? {} : { workspace })}
          onRequestNotificationPermission={onRequestNotificationPermission}
          onFastModeChange={(enabled, settings) => onProjectTaskDefaultsChange(settings, enabled)}
          onSettingsChange={(settings, _field, fastMode) =>
            settingsMutation.mutateAsync({ settings, fastMode }).then(() => undefined)
          }
          onSubmissionStateChange={handleSubmissionStateChange}
          onTaskStarted={onTaskStarted}
          onTurnStarted={(turn, input, messageAttachments) => {
            const confirmedStartedAt = getSubmissionStartedAt() ?? turn.startedAt;
            setSubmittedPromptState({
              prompt: {
                input,
                messageAttachments,
                ...(confirmedStartedAt === null ? {} : { submissionStartedAt: confirmedStartedAt }),
                turn,
              },
              taskScope,
            });
          }}
          projectId={projectId}
          projectName={projectName}
          projectPath={projectPath}
          projectPathOpenAvailable={projectPathOpenAvailable}
          projectPathOpenDisabled={projectPathOpenDisabled}
          projectRoots={projectRoots}
          projectToolsEnabled={projectToolsEnabled}
          selectedProjectRootId={selectedProjectRootId}
          {...(gitStatus === undefined ? {} : { gitStatus })}
          runtime={runtime}
          settings={
            capabilities?.runtime === "acp" ||
            runtime.metadata?.runtime === "acp" ||
            startingSnapshot?.runtime === "acp"
              ? undefined
              : (runtime.metadata?.settings ?? startingSnapshot?.settings ?? fallbackSettings)
          }
          skills={skills}
          taskId={taskId}
        />
      </MessageFollowupProvider>
    </MessageEditProvider>
  );
});
