import { useQueuedEdit } from "@codexly/ui/core/queued-edit";
import { useGenerationEnabled } from "@codexly/ui/core/use-application-settings";
import { useAcpPromptStop } from "@codexly/ui/core/acp-prompt-stop";
import { createNativeAttachmentDrop } from "../../../platform/tauri/attachment-drop.js";
import { createComposerDraftActions, createComposerOptimizationButton } from "./workbench-composer-followup.js";
import type { AgentTaskSettings } from "@/protocol/index.js";
import { useEffect, useImperativeHandle, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/i18n.js";
import { AsyncQuestionComposer } from "@codexly/ui/core/async-question-composer";
import { notifyActionError,notifyActionSuccess } from "../../notifications/action-notifications.js";
import { getTaskStoreUserMessageIds } from "../composer-queue-state.js";
import { ProjectTodoComposerGate, useProjectTodoEditing } from "@codexly/ui/core/project-todo-context";
import { interruptComposerTurn } from "@codexly/ui/core/composer-interrupt";
import { resolveComposerSubmitAction } from "@codexly/workbench/composer-state";
import { ComposerAttachmentPicker } from "@codexly/ui/core/composer-attachment-picker";
import { isPromptSkillContentEmpty } from "@codexly/frontend-core/prompt-content";
import { useWorkbenchBranchSwitch } from "../hooks/use-workbench-branch-switch.js";
import { useComposerQueue } from "@codexly/ui/core/use-composer-queue";
import { useComposerMenuDismiss } from "../hooks/use-composer-menu-dismiss.js";
import { createComposerCommands } from "@codexly/workbench/workbench-composer-commands";
import { createProjectTodoComposerActions } from "@codexly/ui/core/project-todo-composer-actions";
import type { WorkbenchComposerProps } from "@codexly/workbench/workbench-composer-contracts";
import { useComposerSession } from "@codexly/workbench/workbench-composer-session";
import { createComposerSubmission } from "@codexly/workbench/workbench-composer-submission";
import { createComposerHandle } from "./workbench-composer-handle.js";
import { WorkbenchComposerView } from "./workbench-composer-view.js";
export * from "@codexly/workbench/workbench-composer-contracts";
export * from "@codexly/workbench/composer-state";
export function WorkbenchComposerBase({
  acp,
  engineControls,
  engineCommands,
  composerRef,
  capabilities,
  captureSubmitVisible = true,
  captureSubmitLabel,
  client,
  fastModeAvailable,
  fastModeDefault,
  footerVisible = true,
  followUpBehavior: preferredFollowUpBehavior,
  composerDraftId,
  initialDraft,
  initialTodoId,
  models,
  modelsError,
  modelsPending,
  onDirectSubmission,
  onSubmissionFailed,
  onCaptureSubmission,
  onFastModeChange,
  onInputStateChange,
  onOpenProjectPath,
  onProjectRootChange,
  workspace,
  onSettingsChange,
  onSubmissionStateChange,
  onTaskCreated,
  onTaskStarted,
  onTurnStarted,
  projectId,
  projectName,
  projectPath,
  projectPathOpenDisabled,
  projectRoots,
  projectToolsEnabled = true,
  selectedProjectRootId,
  gitStatus,
  runtime,
  settings,
  skills,
  taskId,
}: WorkbenchComposerProps) {
  const promptOptimizationEnabled = useGenerationEnabled(client, "promptOptimizationEnabled");
  const { t, i18n } = useTranslation(["workbench", "settings"]);
  const { t:questionText }=useTranslation("conversation");
  const todoEditing=useProjectTodoEditing(projectId,initialTodoId);
  const {editingTodoId:editingProjectDraftId,projectTodos: projectDraftStore,todos:projectDrafts}=todoEditing;
  const session = useComposerSession({
    language: i18n.language, t, notifyActionError,
    acp,
    engineCommands,
    capabilities,
    client,
    composerDraftId,
    editingTodoId:editingProjectDraftId,
    gitStatus,
    models,
    initialDraft,
    onSubmissionStateChange,
    projectId,
    projectPath,
    projectToolsEnabled,
    projectTodos:projectDraftStore,
    runtime,
    settings,
    skills,
    taskId,
  });
  const {
    activeCommandIndex,
    activeCommandItemId,
    activeSettings,
    activeTaskId,
    activeTurnId,
    attachmentCount,
    attachments,
    attachmentsDisabled,
    baseBranches,
    canInterrupt,
    canSteer,
    canSubmit,
    clearComposerInput,
    restoreComposerInput,
    closeCommandMenu,
    closeFileMenu,
    commandMenuId,
    commandMenuOpen,
    commandSurfaceRef,
    composerMode,
    composerController,
    composerScope,
    contextUsage,
    draftInputDisabled,
    filteredCommands,
    filteredSkills,
    fileMenuOpen,
    fileSearchError, fileSearchPending,
    fileSearchResults, filePageActions,
    handleAttachmentsChange,
    handlePromptChange,
    isSubmitting,
    isCurrentSubmissionTarget,
    menuItemCount,
    navigatePromptHistory,
    pendingTask,
    promptContent,
    promptSubmission,
    referenceProjectPath,
    reviewMenuMode,
    routeScope,
    selectedModel,
    selectedReasoningEffort,
    selectFileReference,
    setActiveCommandIndex,
    setAttachmentPickerKind,
    setIsSubmitting,
    setMutationError,
    setComposerModeState,
    setReviewMenuMode,
    setSettingsOverride,
    skillEditorRef,
    state,
    turnControlsDisabled,
  } = session;
  // 偏好设为引导时，尚未公布该能力的 ACP 会话仍可接收排队消息。
  const followUpBehavior = capabilities?.runtime === "acp" && !canSteer
    ? "queue"
    : preferredFollowUpBehavior;
  const [fastModeSelection, setFastModeSelection] =
    useState<Readonly<{ enabled: boolean; scope: string }>>();
  const fastModeSelected =
    fastModeSelection?.scope === composerScope ? fastModeSelection.enabled : fastModeDefault;
  const fastModeEnabled = fastModeAvailable && fastModeSelected;
  const {
    attachmentUploadPromises,
    isCurrentScope,
    uploadAttempts,
    uploadedAttachments,
  } = composerController;
  const updateSettings = (nextSettings: AgentTaskSettings, field: keyof AgentTaskSettings) => {
    const requestScope = routeScope;
    setSettingsOverride({ scope: requestScope, settings: nextSettings });
    setMutationError(null);
    // 设置写回由用户事件直接触发，避免 effect 重放或并发渲染造成重复请求。
    return Promise.resolve().then(() => onSettingsChange(nextSettings, field, fastModeSelected)).catch((error) => {
      if (!isCurrentScope(requestScope)) return;
      setSettingsOverride((current) => current?.settings === nextSettings ? undefined : current);
      setMutationError(error instanceof Error ? error : new Error("Task settings update failed"));
    });
  };
  const branchMutation = useWorkbenchBranchSwitch({
    client,
    gitStatus,
    isCurrentScope,
    projectId,
    rootPath: projectPath,
    routeScope,
  });
  useComposerMenuDismiss({
    closeCommandMenu,
    closeFileMenu,
    commandMenuOpen,
    commandSurfaceRef,
    fileMenuOpen,
    turnControlsDisabled,
  });
  const composerQueue = useComposerQueue({
    client,
    handleAttachmentsChange,
    projectId,
    replacePromptContent: session.replacePromptContent,
    routeScope,
    runtime,
    skillEditorRef,
    skills,
    taskId,
  });
  const promptStop = useAcpPromptStop(routeScope, acp?.stop, setMutationError);
  const submitPrompt = createComposerSubmission({
    supportsSkills:capabilities?.skills.use===true,
    notifyActionError,
    beginAcpStop: promptStop.begin,
    ...(acp ? {acp} : {}),
    activeUserMessageIds:
      runtime?.store === undefined
        ? []
        : getTaskStoreUserMessageIds(runtime.store.getState(), activeTurnId),
    activeSettings,
    activeTaskId,
    activeTurnId,
    canSteer,
    canSubmit,
    clearComposerInput,
    restoreComposerInput,
    client,
    workspacePath: selectedProjectRootId.startsWith("worktree") ? projectPath : undefined,
    controller: composerController,
    composerMode,
    followUpBehavior,
    fastMode: fastModeEnabled,
    isCurrentSubmissionTarget,
    onDirectSubmission,
    onSubmissionFailed,
    onCaptureSubmission,
    onGoalStarted: () => setComposerModeState(undefined),
    onSteerAccepted: composerQueue.onSteerAccepted,
    onTaskCreated,
    onTaskStarted,
    onTurnStarted,
    pendingTask,
    projectId,
    promptContent,
    routeScope,
    selectedModel,
    selectedReasoningEffort,
    editingQueuedSubmission: composerQueue.editingId !== undefined,
    saveQueuedSubmission: composerQueue.saveQueuedSubmission,
    skillEditorRef,
    state,
    taskId,
    t,
    turnControlsDisabled,
  });
  const hasComposerInput = !isPromptSkillContentEmpty(promptContent) || attachmentCount > 0;
  const queuedEdit = useQueuedEdit(composerQueue, session, hasComposerInput, isCurrentScope, t);
  // 捕获模式的外层保存按钮只订阅轻量布尔值，避免复制完整 Composer 草稿。
  useEffect(() => onInputStateChange?.(hasComposerInput), [hasComposerInput, onInputStateChange]);
  const projectDraftActions = createProjectTodoComposerActions({
    actionLock: session.composerController.actionLock,
    attachmentUploadPromises,
    attachments,
    clearComposerInput,
    client,
    editingTodoId: editingProjectDraftId,
    fallbackErrors: {
      attachmentUpload: t("composer.attachmentUploadFailed"),
      saveTodo: t("composer.saveTodoFailed"),
    },
    hasComposerInput,
    isCurrentScope,
    isSubmitting,
    onAttachmentsChange: handleAttachmentsChange,
    onEditingComplete: todoEditing.complete,
    onPromptChange: handlePromptChange,
    projectTodos: projectDraftStore,
    projectId,
    promptContent,
    routeScope,
    setIsSubmitting,
    setMutationError,
    skillEditorRef,
    submitPrompt,
    uploadAttempts,
    uploadedAttachments,
  });
  useImperativeHandle(composerRef, () => ({ ...createComposerHandle({
    disabled: turnControlsDisabled,
    ...createComposerDraftActions(session, skills),
    buildPlanPrompt: t("composer.buildPlanPrompt"),
    clearMode: () => setComposerModeState(undefined),
    referenceProjectPath,
    submitPrompt,
    submitCurrent: () =>
      submitPrompt({
        files: attachments,
        text: promptSubmission.text,
      }),
  }), hasDraftChanges: () => acp?.captureConfigChanged === true ||
      (initialDraft !== undefined && (promptContent !== initialDraft.content || attachments !== initialDraft.attachments)),
  }));
  const {
    executePromptCommand,
    executeReviewTarget,
    getCommandAvailability,
    selectActiveCommandItem,
    selectSkill,
  } = createComposerCommands({
    notifyActionSuccess,
    capabilities,
    client,
    onTaskCreated,
    onTaskStarted,
    projectId,
    session,
    submitPrompt,
    t,
    taskId,
  });
  const interruptTurn = async () => {
    if (promptStop.pending) return promptStop.stop();
    const requestScope = routeScope;
    if (
      !canInterrupt ||
      activeTaskId === undefined ||
      activeTurnId === undefined ||
      turnControlsDisabled
    ) {
      return;
    }
    await interruptComposerTurn(client,projectId,requestScope,activeTaskId,activeTurnId,session.composerController);
  };
  const submitAction = promptStop.pending ? "interrupt" : composerQueue.editingId !== undefined && hasComposerInput ? "queue" : resolveComposerSubmitAction(state, hasComposerInput, followUpBehavior, canSteer);
  const nativeDrop = useMemo(() => createNativeAttachmentDrop(client, projectId), [client, projectId]);
  const composerView = (
    <WorkbenchComposerView
      {...(acp ? {acp} : {})}
      nativeDrop={nativeDrop}
      promptOptimization={promptOptimizationEnabled ? createComposerOptimizationButton(session, client, projectId, skills, i18n.language) : undefined}
      engineControls={engineControls}
      asyncQuestions={<AsyncQuestionComposer key={session.composerScope} session={session} client={client}
        notifyActionError={notifyActionError} t={(key,values)=>questionText(key,values??{})} projectId={projectId} taskId={taskId} store={runtime?.store}
        onDirectSubmission={onDirectSubmission} onTurnStarted={onTurnStarted} onSteerAccepted={composerQueue.onSteerAccepted}/>}
      activeCommandIndex={activeCommandIndex}
      activeCommandItemId={activeCommandItemId}
      activeSettings={activeSettings}
      activeTurnId={activeTurnId}
      generationRuntime={runtime}
      attachments={attachments}
      attachmentsDisabled={attachmentsDisabled}
      baseBranches={baseBranches}
      pendingAcpStop={promptStop.pending}
      stoppingAcpPrompt={promptStop.stopping}
      canInterrupt={canInterrupt}
      canSteer={canSteer}
      canSubmit={canSubmit}
      captureMode={onCaptureSubmission !== undefined || acp?.capture !== undefined}
      captureSubmitVisible={captureSubmitVisible}
      {...(captureSubmitLabel === undefined ? {} : { captureSubmitLabel })}
      commandMenuId={commandMenuId}
      commandMenuOpen={commandMenuOpen}
      commandPending={session.commandPending}
      commandSurfaceRef={commandSurfaceRef}
      composerMode={composerMode}
      composerScope={composerScope}
      contextUsage={contextUsage}
      {...(workspace === undefined ? {} : { workspace })}
      creatingBranch={branchMutation.creatingBranch}
      draftInputDisabled={draftInputDisabled}
      filteredCommands={filteredCommands}
      filteredSkills={filteredSkills}
      fileMenuOpen={fileMenuOpen}
      fileSearchError={fileSearchError}
      fileSearchPending={fileSearchPending}
      fileSearchResults={fileSearchResults}
      filePageActions={filePageActions}
      fastModeAvailable={fastModeAvailable}
      fastModeEnabled={fastModeEnabled}
      footerVisible={footerVisible}
      getCommandAvailability={getCommandAvailability}
      gitStatus={gitStatus}
      goal={runtime?.metadata?.goal}
      hasComposerInput={hasComposerInput}
      editingProjectDraftId={editingProjectDraftId}
      isSubmitting={isSubmitting}
      menuItemCount={menuItemCount}
      moveQueuedPrompt={(queuedPromptId, offset) => {
        void composerQueue.moveQueuedPrompt(queuedPromptId, offset).catch(setMutationError);
      }}
      models={models}
      modelsError={modelsError}
      modelsPending={modelsPending}
      editQueuedPrompt={queuedEdit.request}
      onComposerModeRemove={() => {
        setComposerModeState(undefined);
      }}
      onProjectDraftDelete={(draftId) => void todoEditing.remove(draftId)}
      onProjectDraftRestore={(draftId) => todoEditing.restore(draftId, clearComposerInput)}
      onProjectDraftSave={() => void projectDraftActions.save()}
      onAttachmentsChange={projectDraftActions.changeAttachments}
      onBranchCreate={branchMutation.createBranch}
      onBranchChange={branchMutation.switchBranch}
      onExecuteCommand={(command) => {
        void executePromptCommand(command);
      }}
      onExecuteReview={(target) => {
        void executeReviewTarget(target);
      }}
      onFastModeChange={(enabled) => {
        setFastModeSelection({ enabled, scope: composerScope });
        if (activeSettings === undefined) return;
        void Promise.resolve(onFastModeChange(enabled, activeSettings)).catch(() => undefined);
      }}
      onInterrupt={() => {
        void interruptTurn();
      }}
      onOpenProjectPath={onOpenProjectPath}
      onProjectRootChange={onProjectRootChange}
      onOpenReviewBranches={() => {
        setActiveCommandIndex(0);
        setReviewMenuMode("branches");
      }}
      onPromptChange={projectDraftActions.changePrompt}
      onPromptHistoryNavigate={navigatePromptHistory}
      onSelectActiveCommand={selectActiveCommandItem}
      onSelectAttachmentKind={setAttachmentPickerKind}
      onSelectFileReference={selectFileReference}
      onSelectSkill={selectSkill}
      onSettingsChange={updateSettings}
      onSubmit={(message) => void projectDraftActions.submit(message)}
      onViewError={setMutationError}
      projectPath={projectPath}
      projectPathOpenDisabled={projectPathOpenDisabled}
      projectRoots={projectRoots}
      projectToolsEnabled={projectToolsEnabled}
      projectDrafts={projectDrafts}
      projectId={projectId}
      projectName={projectName ?? projectId}
      promptContent={promptContent}
      queuedPrompts={composerQueue.queuedPrompts}
      removeQueuedPrompt={(queuedPromptId) => {
        void composerQueue.removeQueuedPrompt(queuedPromptId).catch(setMutationError);
      }}
      reviewMenuMode={reviewMenuMode}
      sandboxModeSelectable
      selectedModel={selectedModel}
      selectedReasoningEffort={selectedReasoningEffort}
      selectedProjectRootId={selectedProjectRootId}
      setActiveCommandIndex={setActiveCommandIndex}
      skills={skills}
      skillEditorRef={skillEditorRef}
      state={state} writeAccess={runtime?.writeAccess}
      steerQueuedPrompt={(queuedPrompt) => {
        void composerQueue.sendQueuedPrompt(queuedPrompt).catch(setMutationError);
      }}
      submitAction={submitAction}
      switchingBranch={branchMutation.switchingBranch}
      taskId={taskId}
      turnControlsDisabled={turnControlsDisabled}
    />
  );
  return (
    <>
      <ProjectTodoComposerGate t={t} active={initialTodoId !== undefined} query={todoEditing.query}>
        {composerView}
      </ProjectTodoComposerGate>
      {queuedEdit.dialog}
      <ComposerAttachmentPicker client={client} projectId={projectId} session={session} t={t}
        translate={(key,values)=>questionText(key,values??{})} onError={notifyActionError} onSuccess={notifyActionSuccess} />
    </>
  );
}
