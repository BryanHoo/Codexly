import { useQueuedEdit } from "@codexly/ui/core/queued-edit";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { useAcpPromptStop } from "@codexly/ui/core/acp-prompt-stop";
import * as draft from "../workbench-composer-followup.js";
import { useEffect, useImperativeHandle, useState } from "react";
import { createComposerHandle } from "../workbench-composer-handle.js";
import { errorGuidance } from "@codexly/frontend-core/action-feedback";
import { useErrorNotification } from "@codexly/ui/core/use-error-notification";
import {
  ProjectTodoComposerGate,
  useProjectTodoEditing,
} from "@codexly/ui/core/project-todo-context";
import { useComposerSettingsUpdate } from "../workbench-composer-settings.js";
import { useComposerMenuDismissal } from "../workbench-composer-menus.js";
import { useTranslation } from "react-i18next";
import { AsyncQuestionComposer } from "@codexly/ui/core/async-question-composer";
import { notifyActionError, notifyActionSuccess } from "../action-notifications.js";
import { getTaskStoreUserMessageIds } from "@codexly/ui/core/composer-queue-state";
import { interruptComposerTurn } from "@codexly/ui/core/composer-interrupt";
import { isPromptSkillContentEmpty } from "@codexly/frontend-core/prompt-content";
import { useWorkbenchBranchSwitch } from "../use-workbench-branch-switch.js";
import { useComposerQueue } from "@codexly/ui/core/use-composer-queue";
import { createComposerCommands } from "../workbench-composer-commands.js";
import { createProjectTodoComposerActions } from "@codexly/ui/core/project-todo-composer-actions";
import type { WorkbenchComposerProps } from "../workbench-composer-contracts.js";
import { useComposerSession } from "../workbench-composer-session.js";
import { createComposerSubmission } from "../workbench-composer-submission.js";
import { ComposerAttachmentPicker } from "@codexly/ui/core/composer-attachment-picker";
import { WorkbenchComposerView } from "./workbench-composer-view.js";
export function WorkbenchComposerBase({
  acp,
  engineControls,
  engineCommands,
  composerRef,
  capabilities,
  captureSubmitVisible = true,
  captureSubmitLabel,
  nativeDrop,
  terminal,
  showDeploymentHostAttachments = false,
  client,
  composerDraftId,
  fastModeAvailable,
  fastModeDefault,
  followUpBehavior: preferredFollowUpBehavior,
  footerVisible = true,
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
  onRequestNotificationPermission,
  onSettingsChange,
  onSubmissionStateChange,
  onTaskCreated,
  onTaskStarted,
  onTurnStarted,
  projectId,
  projectName,
  projectPath,
  projectPathOpenAvailable = true,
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
  const { t, i18n } = useTranslation(["workbench", "settings"]);
  const { t: questionText } = useTranslation("conversation");
  useErrorNotification(
    modelsError === null
      ? null
      : (errorGuidance(modelsError, i18n.language) ?? t("composer.modelListFailed")),
  );
  const todoEditing = useProjectTodoEditing(projectId, initialTodoId);
  const { editingTodoId, projectTodos, todos } = todoEditing;
  const session = useComposerSession({
    language: i18n.language,
    t,
    acp,
    engineCommands,
    capabilities,
    composerDraftId,
    client,
    editingTodoId,
    gitStatus,
    models,
    initialDraft,
    onSubmissionStateChange,
    projectId,
    projectPath,
    projectToolsEnabled,
    projectTodos,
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
    fileSearchError,
    fileSearchPending,
    fileSearchResults,
    filePageActions,
    handleAttachmentsChange,
    handlePromptChange,
    isSubmitting,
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
  const followUpBehavior =
    capabilities?.runtime === "acp" && !canSteer ? "queue" : preferredFollowUpBehavior;
  const [fastModeSelection, setFastModeSelection] = useState<{ enabled: boolean; scope: string }>();
  const fastModeSelected =
    fastModeSelection?.scope === composerScope ? fastModeSelection.enabled : fastModeDefault;
  const fastModeEnabled = fastModeAvailable && fastModeSelected;
  const { isCurrentScope, attachmentUploadPromises, uploadAttempts, uploadedAttachments } =
    composerController;
  const updateSettings = useComposerSettingsUpdate({
    routeScope,
    fastModeSelected,
    onSettingsChange,
    isCurrentScope,
    setSettingsOverride,
    setMutationError,
  });
  const branchMutation = useWorkbenchBranchSwitch({
    client,
    gitStatus,
    isCurrentScope,
    projectId,
    rootPath: projectPath,
    routeScope,
  });
  useComposerMenuDismissal(session);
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
  const clearMode = () => {
    setComposerModeState(undefined);
  };
  const submitPrompt = createComposerSubmission({
    connectionId: useServerScope()?.id,
    isCurrentSubmissionTarget: session.isCurrentSubmissionTarget,
    supportsSkills: capabilities?.skills.use === true,
    notifyActionError,
    beginAcpStop: promptStop.begin,
    ...(acp ? { acp } : {}),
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
    editingQueuedSubmission: composerQueue.editingId !== undefined,
    followUpBehavior,
    fastMode: fastModeEnabled,
    onDirectSubmission,
    onSubmissionFailed,
    onCaptureSubmission,
    onGoalStarted: clearMode,
    onSteerAccepted: composerQueue.onSteerAccepted,
    onRequestNotificationPermission,
    onTaskCreated,
    onTaskStarted,
    onTurnStarted,
    pendingTask,
    projectId,
    promptContent,
    routeScope,
    selectedModel,
    selectedReasoningEffort,
    saveQueuedSubmission: composerQueue.saveQueuedSubmission,
    skillEditorRef,
    state,
    taskId,
    t,
    turnControlsDisabled,
  });
  useImperativeHandle(composerRef, () =>
    createComposerHandle({
      ...draft.createComposerDraftActions(session, skills, initialDraft, acp?.captureConfigChanged),
      disabled: turnControlsDisabled,
      buildPlanPrompt: t("composer.buildPlanPrompt"),
      clearMode,
      referenceProjectPath,
      submitPrompt,
      submitCurrent: () => submitPrompt({ files: attachments, text: promptSubmission.text }),
    }),
  );
  const {
    executePromptCommand,
    executeReviewTarget,
    getCommandAvailability,
    selectActiveCommandItem,
    selectSkill,
  } = createComposerCommands({
    capabilities,
    client,
    onRequestNotificationPermission,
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
    await interruptComposerTurn(
      client,
      projectId,
      requestScope,
      activeTaskId,
      activeTurnId,
      session.composerController,
    );
  };
  const hasComposerInput = !isPromptSkillContentEmpty(promptContent) || attachmentCount > 0;
  const queuedEdit = useQueuedEdit(composerQueue, session, hasComposerInput, isCurrentScope, t);
  useEffect(() => onInputStateChange?.(hasComposerInput), [hasComposerInput, onInputStateChange]);
  const todoActions = createProjectTodoComposerActions({
    actionLock: session.composerController.actionLock,
    attachments,
    clearComposerInput,
    client,
    editingTodoId,
    fallbackErrors: {
      attachmentUpload: t("composer.attachmentUploadFailed"),
      saveTodo: t("composer.saveTodoFailed"),
    },
    onAttachmentsChange: handleAttachmentsChange,
    onPromptChange: handlePromptChange,
    hasComposerInput,
    isCurrentScope,
    isSubmitting,
    onEditingComplete: todoEditing.complete,
    projectId,
    projectTodos,
    promptContent,
    routeScope,
    setIsSubmitting,
    setMutationError,
    skillEditorRef,
    submitPrompt,
    attachmentUploadPromises,
    uploadAttempts,
    uploadedAttachments,
  });
  const { editingId } = composerQueue;
  const submitAction = draft.composerAction(editingId, session, hasComposerInput, followUpBehavior);
  const optimize = draft.useOptimizeButton(session, client, projectId, skills, i18n.language);
  const composerView = (
    <WorkbenchComposerView
      {...(acp ? { acp } : {})}
      client={client}
      nativeDrop={nativeDrop}
      terminal={terminal}
      captureSubmitLabel={captureSubmitLabel}
      promptOptimization={optimize}
      engineControls={engineControls}
      asyncQuestions={
        <AsyncQuestionComposer
          key={session.composerScope}
          session={session}
          client={client}
          notifyActionError={notifyActionError}
          t={(key, values) => questionText(key, values ?? {})}
          projectId={projectId}
          taskId={taskId}
          store={runtime?.store}
          onDirectSubmission={onDirectSubmission}
          onTurnStarted={onTurnStarted}
          onSteerAccepted={composerQueue.onSteerAccepted}
        />
      }
      activeCommandIndex={activeCommandIndex}
      activeCommandItemId={activeCommandItemId}
      activeSettings={activeSettings}
      activeTurnId={activeTurnId}
      generationRuntime={runtime}
      attachments={attachments}
      attachmentsDisabled={attachmentsDisabled}
      baseBranches={baseBranches}
      acpStop={promptStop}
      canInterrupt={canInterrupt}
      canSteer={canSteer}
      canSubmit={canSubmit}
      captureMode={onCaptureSubmission !== undefined || acp?.capture !== undefined}
      captureSubmitVisible={captureSubmitVisible}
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
      editingTodoId={editingTodoId}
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
      isSubmitting={isSubmitting}
      menuItemCount={menuItemCount}
      moveQueuedPrompt={(queuedPromptId, offset) => {
        void composerQueue.moveQueuedPrompt(queuedPromptId, offset).catch(setMutationError);
      }}
      models={models}
      modelsPending={modelsPending}
      editingQueueId={editingId}
      editQueuedPrompt={queuedEdit.request}
      onComposerModeRemove={clearMode}
      onProjectTodoDelete={(todoId) => {
        void todoEditing.remove(todoId);
      }}
      onProjectTodoRestore={(todoId) => {
        todoEditing.restore(todoId, clearComposerInput);
      }}
      onProjectTodoSave={() => {
        void todoActions.save();
      }}
      onAttachmentsChange={todoActions.changeAttachments}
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
      onInterrupt={() => void interruptTurn()}
      onOpenProjectPath={onOpenProjectPath}
      onProjectRootChange={onProjectRootChange}
      onOpenReviewBranches={() => {
        setActiveCommandIndex(0);
        setReviewMenuMode("branches");
      }}
      onPromptChange={todoActions.changePrompt}
      onPromptHistoryNavigate={navigatePromptHistory}
      onSelectActiveCommand={selectActiveCommandItem}
      onSelectAttachmentKind={setAttachmentPickerKind}
      onSelectFileReference={selectFileReference}
      onSelectSkill={selectSkill}
      onSettingsChange={updateSettings}
      onSubmit={(message) => void todoActions.submit(message)}
      onViewError={setMutationError}
      projectPath={projectPath}
      projectPathOpenAvailable={projectPathOpenAvailable}
      projectPathOpenDisabled={projectPathOpenDisabled}
      projectRoots={projectRoots}
      projectToolsEnabled={projectToolsEnabled}
      projectId={projectId}
      projectName={projectName ?? projectId}
      projectTodos={todos}
      promptContent={promptContent}
      promptSubmissionText={promptSubmission.text}
      queuedPrompts={composerQueue.queuedPrompts}
      removeQueuedPrompt={(queuedPromptId) => {
        void composerQueue.removeQueuedPrompt(queuedPromptId).catch(setMutationError);
      }}
      reviewMenuMode={reviewMenuMode}
      sandboxModeSelectable
      selectedModel={selectedModel}
      selectedReasoningEffort={selectedReasoningEffort}
      selectedProjectRootId={selectedProjectRootId}
      showDeploymentHostAttachments={showDeploymentHostAttachments}
      setActiveCommandIndex={setActiveCommandIndex}
      skills={skills}
      skillEditorRef={skillEditorRef}
      writeAccess={runtime?.writeAccess}
      state={state}
      steerQueuedPrompt={(queuedPrompt) => {
        void composerQueue.sendQueuedPrompt(queuedPrompt).catch(setMutationError);
      }}
      submitAction={promptStop.pending ? "interrupt" : submitAction}
      switchingBranch={branchMutation.switchingBranch}
      taskId={taskId}
      turnControlsDisabled={turnControlsDisabled}
    />
  );
  return (
    <>
      {queuedEdit.dialog}
      <ProjectTodoComposerGate t={t} active={initialTodoId !== undefined} query={todoEditing.query}>
        {composerView}
      </ProjectTodoComposerGate>
      <ComposerAttachmentPicker
        client={client}
        projectId={projectId}
        session={session}
        t={t}
        translate={(key, values) => questionText(key, values ?? {})}
        onError={notifyActionError}
        onSuccess={notifyActionSuccess}
      />
    </>
  );
}
