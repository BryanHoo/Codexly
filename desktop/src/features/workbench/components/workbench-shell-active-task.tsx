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
} from "@/protocol/index.js";
import { useMutation } from "@tanstack/react-query";
import { memo, useEffect, useState, type RefObject } from "react";
import { toast } from "@codexly/ui/core/notifications";

import { i18n } from "../../../i18n/i18n.js";
import { NativeCommandError } from "../../../platform/tauri/native-client.js";
import type { MessageFileReference } from "../../../shared/components/agent/message.js";
import {
  mergeSubmittedPromptIntoSnapshot,
  type RuntimeTaskSnapshot,
} from "../../conversation/runtime/task-runtime.js";
import type { TaskRuntimeView } from "../../conversation/runtime/use-task-runtime.js";
import type { AgentFileChange } from "../../diff/file-change.js";
import type { NativeWorkbenchClient } from "../../projects/project-queries.js";
import { taskSettingsMutationOptions } from "../../projects/project-queries.js";
import { AsyncQuestionProvider } from "./async-question-session.js";
import { AsyncQuestionDock } from "./async-question-dock.js";
import type { PendingPrompt } from "./pending-prompt.js";
import type { PendingRequestResolution } from "./pending-request.js";
import { TaskTimeline } from "./task-timeline.js";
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
  onProjectTaskDefaultsChange,
  onOpenProjectPath,
  onProjectRootChange,
  workspace,
  onTaskStarted,
  projectId,
  projectName,
  projectPath,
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
  client: NativeWorkbenchClient;
  composerRef: RefObject<WorkbenchComposerHandle | null>;
  fallbackSettings: AgentTaskSettings;
  fastModeAvailable: boolean;
  fastModeDefault: boolean;
  followUpBehavior: AgentGlobalSettings["followUpBehavior"];
  models: readonly AgentModel[];
  modelsError: Error | null;
  modelsPending: boolean;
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
  const taskScope = `${projectId}:${taskId}`;
  const writeBlocked = runtime.writeAccess === "external";
  const runTaskAction = async <T,>(action: () => Promise<T>): Promise<T> => {
    if (writeBlocked || runtime.store?.getState().writeAccess === "external") {
      throw new NativeCommandError("CODEX_THREAD_BUSY", i18n.t("composer.threadBusy", { ns: "workbench" }));
    }
    try { return await action(); } catch (error) {
      if (error instanceof NativeCommandError && error.code === "CODEX_THREAD_BUSY") {
        runtime.store?.getState().setWriteAccess("external");
      }
      throw error;
    }
  };
  const answerQuestions = useStableCallback(
    (text: string) => composerRef.current?.answerQuestions(text) ?? Promise.resolve(false),
  );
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
  // turn.started 可先于提交响应到达，立即绑定实时回合，避免回合与尾部重复显示运行态。
  const retainedSubmissionTurnId =
    submissionStartedAt === undefined ? submittedPrompt?.turn.id : runtime.activeTurnId;
  useEffect(() => {
    const store = runtime.store;
    if (store === undefined || submittedPrompt === undefined) {
      return;
    }
    const state = store.getState();
    if (state.checkpoint === null || hasSubmittedPrompt(
      state, submittedPrompt.turn.id, Boolean(submittedPrompt.messageAttachments?.length),
    )) return;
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
    ...taskSettingsMutationOptions(projectId, taskId, client),
    onMutate: () => ({ store: runtime.store }),
    onSuccess(response, _input, context) {
      context?.store?.getState().setTaskSettings(response.settings);
      if (response.reviewerUpdate != null) {
        toast.info(i18n.t(`liveReviewer.${response.reviewerUpdate}`, { ns: "conversation" }));
      }
    },
  });
  const resolvePendingRequest = (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => runTaskAction(() => client.resolvePendingRequest(request, resolution, { idempotencyKey })).then(() => undefined);
  // 历史回合共享操作入口，保持引用稳定以复用已渲染的行，调用时仍读取当前任务。
  const forkTask = useStableCallback(async (lastTurnId: string, idempotencyKey: string, lastItemId?: string) => {
    const response = await runTaskAction(() => client.forkTask(projectId, taskId, { lastTurnId, ...(lastItemId === undefined ? {} : { lastItemId }) }, { idempotencyKey }));
    // 复用统一的新任务入口，保证列表缓存先于路由切换更新。
    onTaskStarted(response.task);
  });

  const buildPlan = useStableCallback(() => composerRef.current?.buildPlan() ?? Promise.resolve(false));
  const selectFollowup = useStableCallback((prompt: string) =>
    composerRef.current?.insertFollowup(prompt),
  );
  const editMessage = useStableCallback((message: EditableUserMessage) =>
    composerRef.current?.editMessage(message),
  );
  return (
    <MessageEditProvider onEdit={writeBlocked ? null : editMessage}>
    <MessageFollowupProvider onSelect={writeBlocked ? null : selectFollowup}>
      {/* 连接期间仍可滚动和查看历史，写入权限由各操作入口单独检查。 */}
      <div className="flex min-h-0 flex-1 flex-col">
      <AsyncQuestionProvider
        enabled={!writeBlocked && runtime.connectionState === "connected"}
        key={taskScope}
        scope={JSON.stringify([projectId, taskId])}
        submit={answerQuestions}
      >
        <TaskTimeline
          pendingRequestsExternal
          {...(writeBlocked ? {} : { onBuildPlan: buildPlan })}
          {...(!writeBlocked && capabilities?.tasks.fork === true ? { onForkTask: forkTask } : {})}
          // Timeline 已携带 Diff 或受控文件引用，普通与临时 Task 共用同一套查看入口。
          onOpenFileDiff={onOpenFileDiff}
          onOpenSourceFile={onOpenSourceFile}
          onReviewFileChanges={onReviewFileChanges}
          onResolvePendingRequest={resolvePendingRequest}
          projectId={projectId}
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
        <PendingRequestDock key={`requests:${taskScope}`} store={runtime.store}
          connected={!writeBlocked && runtime.connectionState === "connected"}
          onResolve={resolvePendingRequest} />
        <AsyncQuestionDock taskStore={runtime.store} />
      </AsyncQuestionProvider>
      </div>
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
        onSubmissionFailed={() => setPendingPrompt(undefined)}
        onOpenProjectPath={onOpenProjectPath}
        onProjectRootChange={onProjectRootChange}
        {...(workspace === undefined ? {} : { workspace })}
        onFastModeChange={(enabled, settings) => onProjectTaskDefaultsChange(settings, enabled)}
        onSettingsChange={async (settings, field, fastMode) => {
          // 点击时捕获精确回合；串行排队期间不得把旧操作重定向到新回合。
          const turnId =
            field === "approvalPolicy" || field === "approvalsReviewer"
              ? runtime.activeTurnId
              : undefined;
          await settingsMutation.mutateAsync({ settings, turnId });
          await onProjectTaskDefaultsChange(settings, fastMode);
        }}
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
        projectPathOpenDisabled={projectPathOpenDisabled}
        projectRoots={projectRoots}
        projectToolsEnabled={projectToolsEnabled}
        selectedProjectRootId={selectedProjectRootId}
        {...(gitStatus === undefined ? {} : { gitStatus })}
        runtime={runtime}
        settings={capabilities?.runtime === "acp" || runtime.metadata?.runtime === "acp" || startingSnapshot?.runtime === "acp" ? undefined : runtime.metadata?.settings ?? startingSnapshot?.settings ?? fallbackSettings}
        skills={skills}
        taskId={taskId}
      />
    </MessageFollowupProvider>
    </MessageEditProvider>
  );
});
