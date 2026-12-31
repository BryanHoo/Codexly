import { useQueuedEdit } from "@codexly/ui/core/queued-edit";
import { useAcpPromptStop } from "@codexly/ui/core/acp-prompt-stop";
import * as draft from "./workbench-composer-followup.js";
import { useEffect, useImperativeHandle, useState } from "react";
import { useAccess } from "../../access/access-context.js";
import { useActionErrorToast } from "../../notifications/use-action-error-toast.js";
import { createComposerQuestions } from "./composer-async-questions.js";
import { ProjectTodoComposerGate } from "./project-todo-composer-gate.js";
import { useComposerSettingsUpdate } from "./workbench-composer-settings.js";
import { useComposerMenuDismissal } from "./workbench-composer-menus.js";
import { useTranslation } from "../../../i18n/i18n.js";
import { getTaskStoreUserMessageIds } from "../composer-queue-state.js";
import { interruptPromptTurn, resolveIdempotencyAttempt } from "../composer-state.js";
import { isPromptSkillContentEmpty } from "./prompt-skill-editor.js";
import { useWorkbenchBranchSwitch } from "../hooks/use-workbench-branch-switch.js";
import { useComposerQueue } from "../hooks/use-composer-queue.js";
import { useProjectTodoEditing } from "../hooks/use-project-todo-editing.js";
import { createComposerCommands } from "./workbench-composer-commands.js";
import { createProjectTodoComposerActions } from "./project-todo-composer-actions.js";
import type { WorkbenchComposerProps } from "./workbench-composer-contracts.js";
import { useComposerSession } from "./workbench-composer-session.js";
import { createComposerSubmission } from "./workbench-composer-submission.js";
import { WorkbenchComposerAttachmentPicker } from "./workbench-composer-attachment-picker.js";
import { WorkbenchComposerView } from "./workbench-composer-view.js";
export function WorkbenchComposerBase({
  acp,
  engineControls,
  engineCommands,
  composerRef,
  capabilities,
  captureSubmitVisible = true,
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
  useActionErrorToast(modelsError, t("composer.modelListFailed"));
  const access = useAccess();
  const todoEditing = useProjectTodoEditing(projectId, initialTodoId);
  const { editingTodoId, projectTodos, todos } = todoEditing;
  const session = useComposerSession({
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
    attachmentPickerKind,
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
  const {
    actionLock: composerActionLock,
    interruptAttempt,
    isCurrentScope,
    attachmentUploadPromises,
    uploadAttempts,
    uploadedAttachments,
  } = composerController;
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
  useComposerMenuDismissal({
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
    onGoalStarted: () => {
      setComposerModeState(undefined);
    },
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
  useImperativeHandle(composerRef, () => ({
    ...draft.createComposerDraftActions(session, skills, initialDraft, acp?.captureConfigChanged),
    buildPlan: () => {
      setComposerModeState(undefined); // 避免后续 Turn 再次请求生成计划。
      return submitPrompt({ files: [], text: t("composer.buildPlanPrompt") }, [], {
        composerMode: null,
        forceAction: "start",
      });
    },
    referenceProjectPath,
    submitCurrent: () => submitPrompt({ files: attachments, text: promptSubmission.text }),
  }));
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
    await composerActionLock.run(async () => {
      const fingerprint = `${activeTaskId}:${activeTurnId}`;
      setIsSubmitting(true);
      setMutationError(null);
      const attempt = resolveIdempotencyAttempt(interruptAttempt.current, fingerprint);
      interruptAttempt.current = attempt;
      try {
        await interruptPromptTurn(client, projectId, activeTaskId, activeTurnId, attempt.key);
      } catch (error) {
        if (isCurrentScope(requestScope)) {
          setMutationError(error instanceof Error ? error : new Error("Turn interruption failed"));
        }
      } finally {
        if (isCurrentScope(requestScope)) {
          setIsSubmitting(false);
        }
      }
    });
  };
  const hasComposerInput = !isPromptSkillContentEmpty(promptContent) || attachmentCount > 0;
  const queuedEdit = useQueuedEdit(composerQueue, session, hasComposerInput, isCurrentScope, t);
  useEffect(() => onInputStateChange?.(hasComposerInput), [hasComposerInput, onInputStateChange]);
  const todoActions = createProjectTodoComposerActions({
    actionLock: composerActionLock,
    attachments,
    clearComposerInput,
    client,
    editingTodoId,
    fallbackError: t("composer.saveTodoFailed"),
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
      promptOptimization={optimize}
      engineControls={engineControls}
      asyncQuestions={createComposerQuestions(session, {
        projectId,
        taskId,
        store: runtime?.store,
        onDirectSubmission,
        onTurnStarted,
        onSteerAccepted: composerQueue.onSteerAccepted,
      })}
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
      onComposerModeRemove={() => {
        setComposerModeState(undefined);
      }}
      onProjectTodoDelete={(todoId) => {
        void todoEditing.remove(todoId);
      }}
      onProjectTodoRestore={(todoId) => {
        todoEditing.restore(todoId, clearComposerInput);
      }}
      onProjectTodoSave={() => {
        void todoActions.save();
      }}
      onAttachmentsChange={(files) => {
        handleAttachmentsChange(files);
        todoEditing.discardIfEmpty(files.length > 0 || !isPromptSkillContentEmpty(promptContent));
      }}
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
      onPromptChange={(content, text, cursorOffset) => {
        handlePromptChange(content, text, cursorOffset);
        todoEditing.discardIfEmpty(attachments.length > 0 || !isPromptSkillContentEmpty(content));
      }}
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
      showDeploymentHostAttachments={access.status?.mode === "lan"}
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
      <ProjectTodoComposerGate active={initialTodoId !== undefined} query={todoEditing.query}>
        {composerView}
      </ProjectTodoComposerGate>
      <WorkbenchComposerAttachmentPicker
        active={isCurrentScope(routeScope)}
        client={client}
        kind={attachmentPickerKind}
        onAdd={(attachment) => {
          handleAttachmentsChange([...attachments, attachment]);
        }}
        onClose={setAttachmentPickerKind.bind(null, undefined)}
        projectId={projectId}
      />
    </>
  );
}
