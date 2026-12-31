import { useAcpDraftCommands } from "@codexly/ui/core/use-acp-draft";
import { useStableCallback } from "@codexly/ui/core/use-stable-callback";
import { resolvePromptCommandTrigger, type PromptCommandTrigger } from "@codexly/frontend-core/prompt-trigger";
import { usePromptSuggestions } from "@codexly/ui/core/saved-prompts-store";
import type {
  AgentCapabilities,
  AgentModel,
  AgentSkill,
  AgentTaskSettings,
  HostFileKind,
  ProjectGitStatus,
  ProjectFileSearchEntry,
} from "@/protocol/index.js";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { PromptInputAttachment } from "../../../shared/components/agent/prompt-input.js";
import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import { useComposerDraftStore, type ComposerDraft } from "../composer-draft-context.js";
import {
  createProjectTodoBinding,
  shouldRestoreComposerBinding,
} from "@codexly/ui/core/project-todo-binding";
import type { ProjectTodoStore } from "@codexly/ui/core/project-todo-store";
import {
  deriveComposerActions,
  deriveComposerInputAvailability,
  deriveComposerState,
  resolveReasoningEffort,
  resolveThreadComposerSettings,
} from "../composer-state.js";
import { useWorkbenchComposerController } from "../hooks/use-workbench-composer-controller.js";
import { useCurrentSubmissionTarget } from "../hooks/use-current-submission-target.js";
import { useProjectFileSearch } from "@codexly/ui/core/use-project-file-search";
import {
  getPromptCommandItems,
  resolvePromptFileMention,
  type PromptFileMention,
} from "./prompt-command.js";
import {
  appendPromptFileReference,
  fileReferencePlainText,
  insertPromptFileReference,
  isPromptTextRange,
  serializePromptSkillContent,
  toPromptSkillSubmission,
  type PromptSkillContent,
  type PromptSkillEditorHandle,
} from "./prompt-skill-editor.js";
import {
  collectPromptHistoryEntriesFromTaskStore,
  resolvePromptHistoryIndex,
  type PromptHistoryDirection,
} from "./prompt-history.js";
import type { ComposerMode, WorkbenchComposerProps } from "./workbench-composer-contracts.js";
import { useComposerInputReset } from "./use-composer-input-reset.js";
import { useTaskPromptPending } from "@codexly/ui/core/task-prompt-submission";

type ComposerSessionOptions = Readonly<{
  acp?: WorkbenchComposerProps["acp"];
  engineCommands?: WorkbenchComposerProps["engineCommands"];
  capabilities: AgentCapabilities | undefined;
  composerDraftId: string | undefined;
  client: WorkbenchComposerProps["client"];
  editingProjectDraftId: string | undefined;
  gitStatus: ProjectGitStatus | undefined;
  models: readonly AgentModel[];
  initialDraft: ComposerDraft | undefined;
  onSubmissionStateChange: WorkbenchComposerProps["onSubmissionStateChange"];
  projectId: string;
  projectPath: string;
  projectToolsEnabled: boolean;
  projectDraftStore: ProjectTodoStore;
  runtime: TaskRuntimeView | undefined;
  settings: AgentTaskSettings | undefined;
  skills: readonly AgentSkill[];
  taskId: string | undefined;
}>;
const emptyProjectFileSearchResults: readonly ProjectFileSearchEntry[] = [];

export function useComposerSession({
  acp,
  engineCommands,
  capabilities,
  composerDraftId,
  client,
  editingProjectDraftId,
  gitStatus,
  models,
  initialDraft,
  onSubmissionStateChange,
  projectId,
  projectPath,
  projectToolsEnabled,
  projectDraftStore,
  runtime,
  settings,
  skills,
  taskId,
}: ComposerSessionOptions) {
  // Git 与文件异步操作绑定当前根；切换根后旧请求不得更新新根的 Composer 状态。
  const engine = runtime?.metadata?.engine ?? "codex";
  const draftId = composerDraftId ?? taskId;
  const routeScope = JSON.stringify([projectId, draftId, projectPath, engine, editingProjectDraftId]);
  const composerDraftStore = useComposerDraftStore();
  const composerDraftBinding = useMemo(
    () =>
      createProjectTodoBinding({
        composerDrafts: composerDraftStore,
        editingTodoId: editingProjectDraftId,
        projectTodos: projectDraftStore,
        projectId,
        taskId: draftId,
      }),
    [draftId, composerDraftStore, editingProjectDraftId, projectDraftStore, projectId],
  );
  const composerScope = composerDraftBinding.scope;
  const initialComposerDraft = initialDraft ?? composerDraftBinding.read();
  const [settingsOverride, setSettingsOverride] = useState<{
    scope: string;
    settings: AgentTaskSettings | undefined;
  }>();
  const [activeCommandIndex, setActiveCommandIndex] = useState(0);
  const [attachments, setAttachments] = useState<readonly PromptInputAttachment[]>(
    initialComposerDraft.attachments,
  );
  const [attachmentPickerKind, setAttachmentPickerKind] = useState<HostFileKind>();
  const [commandMenuOpen, setCommandMenuOpen] = useState(false);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [fileMention, setFileMention] = useState<PromptFileMention>();
  const [fileQuery, setFileQuery] = useState("");
  const [reviewMenuMode, setReviewMenuMode] = useState<"branches" | "scopes" | null>(null);
  const [commandQuery, setCommandQuery] = useState("");
  const [commandSlashCommand, setCommandSlashCommand] = useState<PromptCommandTrigger>();
  const [promptContent, setPromptContent] = useState<PromptSkillContent>(
    initialComposerDraft.content,
  );
  const [promptHistoryIndex, setPromptHistoryIndex] = useState<number | null>(null);
  const [composerModeState, setComposerModeState] =
    useState<Readonly<{ mode: ComposerMode; scope: string }>>();
  const composerController = useWorkbenchComposerController(routeScope, onSubmissionStateChange);
  const {
    isSubmitting: localSubmitting,
    mutationError,
    pendingTaskState,
    reset: resetController,
    setIsSubmitting,
    setMutationError,
    setPendingTaskState,
    setSubmittedTurnState,
    submittedTurnState,
  } = composerController;
  const commandMenuId = useId();
  const commandSurfaceRef = useRef<HTMLDivElement>(null);
  const skillEditorRef = useRef<PromptSkillEditorHandle>(null);
  const promptHistoryDraftRef = useRef<PromptSkillContent>(initialComposerDraft.content);
  const previousRouteScopeRef = useRef(routeScope);
  const previousComposerScopeRef = useRef(composerScope);
  const submittedTurnId =
    submittedTurnState?.scope === routeScope ? submittedTurnState.turnId : undefined;
  const pendingTask = pendingTaskState?.scope === routeScope ? pendingTaskState.task : undefined;
  const submittedTurnStatus =
    submittedTurnId === undefined
      ? undefined
      : runtime?.store?.getState().turnsById[submittedTurnId]?.status;
  const activeTurnId =
    runtime?.activeTurnId ??
    (submittedTurnId !== undefined &&
    (submittedTurnStatus === undefined || submittedTurnStatus === "running")
      ? submittedTurnId
      : undefined);
  const activeTaskId = taskId ?? pendingTask?.id;
  const isSubmitting = useTaskPromptPending(projectId, activeTaskId) || localSubmitting;
  const isCurrentSubmissionTarget = useCurrentSubmissionTarget({ projectId, taskId: activeTaskId });
  const { canInterrupt, canSubmit, canSteer } = deriveComposerActions(
    capabilities,
    activeTaskId !== undefined,
    runtime?.metadata?.acpSession?.canSteer,
  );
  const connectionState = runtime?.connectionState ?? "connected";
  const state = deriveComposerState({
    activeTurnId,
    connectionState,
    isSubmitting,
    mutationFailed: mutationError !== null || runtime?.error !== null,
  });
  const promptSubmission = toPromptSkillSubmission(promptContent);
  const threadConfiguration = runtime?.metadata?.threadConfiguration;
  const activeSettings = useMemo(
    () => settings === undefined ? undefined : resolveThreadComposerSettings(settings, threadConfiguration,
      settingsOverride?.scope === routeScope ? settingsOverride.settings : undefined),
    [routeScope, settings, settingsOverride, threadConfiguration],
  );
  const composerMode = composerModeState?.scope === routeScope ? composerModeState.mode : undefined;
  const selectedModel =
    models.find((model) => model.id === activeSettings?.model) ??
    models.find((model) => model.isDefault) ??
    models[0];
  const selectedReasoningEffort = resolveReasoningEffort(
    selectedModel,
    activeSettings?.reasoningEffort ?? "",
  );
  const contextUsage = runtime?.metadata?.contextUsage;
  const promptHistoryEntries = useMemo(
    () =>
      runtime?.store === undefined
        ? []
        : collectPromptHistoryEntriesFromTaskStore(runtime.store.getState(), skills),
    [runtime, skills],
  );
  const attachmentCount = attachments.length;
  const { attachmentsDisabled, draftInputDisabled, turnControlsDisabled } =
    deriveComposerInputAvailability(state, runtime?.writeAccess);
  const fileSearch = useProjectFileSearch(
    client,
    projectId,
    projectPath,
    fileQuery,
    fileMenuOpen && projectToolsEnabled && !turnControlsDisabled,
    setActiveCommandIndex,
  );
  const fileSearchResults = fileSearch.data?.data ?? emptyProjectFileSearchResults;

  const slashMenuOpen = commandMenuOpen && commandSlashCommand?.trigger === "/";
  const { data: draftCommands, isFetching: loadingCommands } = useAcpDraftCommands(
    client,
    activeTaskId === undefined || acp?.confirmContinuation ? acp?.engine : undefined,
    projectId,
    projectPath,
    slashMenuOpen,
  );
  const { filteredCommands, filteredSkills } = usePromptSuggestions(
    getPromptCommandItems({ projectToolsEnabled, ...(engineCommands === undefined ? {} : { engineCommands }),
      acp: acp && draftCommands ? { ...acp, availableCommands: draftCommands } : acp,
    }),
    capabilities?.skills.use === true ? skills : [],
    commandQuery,
    projectId,
    commandSlashCommand?.trigger,
  );
  const baseBranches = gitStatus?.baseBranches ?? [];
  const menuItemCount = fileMenuOpen
    ? fileSearchResults.length + fileSearch.actions.length
    : reviewMenuMode === "scopes"
      ? 2
      : reviewMenuMode === "branches"
        ? baseBranches.length
        : filteredSkills.length + filteredCommands.length;
  const activeCommandItemId =
    (!commandMenuOpen && !fileMenuOpen) || menuItemCount === 0
      ? undefined
      : `${commandMenuId}-item-${String(activeCommandIndex)}`;
  const handleAttachmentsChange = (files: readonly PromptInputAttachment[]) => {
    setAttachments(files);
    composerDraftBinding.update((current) => ({
      ...current,
      attachments: files,
    }));
  };
  const closeCommandMenu = () => {
    setCommandMenuOpen(false);
    setCommandQuery("");
    setCommandSlashCommand(undefined);
    setReviewMenuMode(null);
  };
  const closeFileMenu = () => {
    setFileMenuOpen(false);
    setFileMention(undefined);
    setFileQuery("");
  };
  const replacePromptContent = (nextContent: PromptSkillContent, cursorOffset?: number) => {
    setPromptContent(nextContent);
    composerDraftBinding.update((current) => ({
      ...current,
      content: nextContent,
    }));
    // 程序化命令直接同步编辑 DOM，避免受控回写破坏 IME 组合缓冲。
    skillEditorRef.current?.replace(nextContent, cursorOffset);
  };
  const navigatePromptHistory = (direction: PromptHistoryDirection) => {
    const nextIndex = resolvePromptHistoryIndex(
      promptHistoryIndex,
      direction,
      promptHistoryEntries.length,
    );
    if (nextIndex === null && promptHistoryIndex === null) {
      return false;
    }
    if (promptHistoryIndex === null) {
      // 首次进入历史时保留未提交草稿，向下越过最新记录时原样恢复。
      promptHistoryDraftRef.current = skillEditorRef.current?.getContent() ?? promptContent;
    }
    const nextContent =
      nextIndex === null ? promptHistoryDraftRef.current : promptHistoryEntries[nextIndex];
    if (nextContent === undefined) {
      return false;
    }
    setPromptHistoryIndex(nextIndex);
    replacePromptContent(nextContent, serializePromptSkillContent(nextContent).length);
    return true;
  };
  const selectFileReference = (file: ProjectFileSearchEntry) => {
    if (fileMention === undefined) {
      return;
    }
    const currentContent = skillEditorRef.current?.getContent() ?? promptContent;
    const nextContent = insertPromptFileReference(currentContent, fileMention, file);
    const cursorPosition = fileMention.start + fileReferencePlainText(file).length;
    replacePromptContent(nextContent, cursorPosition);
    closeFileMenu();
    skillEditorRef.current?.focus(cursorPosition);
  };
  const referenceProjectPath = (file: ProjectFileSearchEntry) => {
    const currentContent = skillEditorRef.current?.getContent() ?? promptContent;
    const nextContent = appendPromptFileReference(currentContent, file);
    const cursorPosition = serializePromptSkillContent(nextContent).length;
    closeCommandMenu();
    closeFileMenu();
    setPromptHistoryIndex(null);
    replacePromptContent(nextContent, cursorPosition);
    skillEditorRef.current?.focus(cursorPosition);
  };
  const selectActiveFileReference = () => {
    if (!fileMenuOpen) {
      return false;
    }
    const file = fileSearchResults[activeCommandIndex];
    if (file !== undefined) {
      selectFileReference(file);
    } else fileSearch.actions[activeCommandIndex - fileSearchResults.length]?.run();
    return true;
  };
  const handlePromptChange = (nextContent: PromptSkillContent, serializedText: string, cursorOffset: number) => {
    setPromptContent(nextContent);
    setPromptHistoryIndex(null);
    composerDraftBinding.update((current) => ({
      ...current,
      content: nextContent,
    }));
    const nextFileMention = resolvePromptFileMention(serializedText, cursorOffset);
    if (
      projectToolsEnabled &&
      nextFileMention !== null &&
      isPromptTextRange(nextContent, nextFileMention)
    ) {
      setActiveCommandIndex(0);
      setCommandMenuOpen(false);
      setCommandQuery("");
      setCommandSlashCommand(undefined);
      setReviewMenuMode(null);
      setFileMenuOpen(true);
      setFileMention(nextFileMention);
      setFileQuery(nextFileMention.query);
      return;
    }
    closeFileMenu();
    const slashCommand = resolvePromptCommandTrigger(
      serializedText,
      cursorOffset,
      draftCommands ?? acp?.availableCommands,
    );
    if (slashCommand === null || !isPromptTextRange(nextContent, slashCommand)) {
      setCommandMenuOpen(false);
      setReviewMenuMode(null);
      setCommandQuery("");
      setCommandSlashCommand(undefined);
      return;
    }
    // `/` 展示全部命令，`#` 仅展示标题匹配的常用提示词；共用解析器保证两端行为一致。
    setActiveCommandIndex(0);
    setCommandMenuOpen(true);
    setReviewMenuMode(null);
    setCommandQuery(slashCommand.query);
    setCommandSlashCommand(slashCommand);
  };
  const { clearComposerInput, restoreComposerInput } = useComposerInputReset({
    binding: composerDraftBinding, handleAttachmentsChange,
    historyDraftRef: promptHistoryDraftRef,
    replacePromptContent,
    setAttachments,
    setHistoryIndex: setPromptHistoryIndex,
    setPromptContent, skillEditorRef,
  });
  useLayoutEffect(() => {
    if (
      !shouldRestoreComposerBinding(
        {
          routeScope: previousRouteScopeRef.current,
          storageScope: previousComposerScopeRef.current,
        },
        { routeScope, storageScope: composerScope },
      )
    ) {
      return;
    }
    previousRouteScopeRef.current = routeScope;
    const composerScopeChanged = previousComposerScopeRef.current !== composerScope;
    if (composerScopeChanged) {
      previousComposerScopeRef.current = composerScope;
      const restoredDraft = composerDraftBinding.read();
      // 切换聊天时恢复对应草稿，同时保留编辑节点和焦点，避免重建原生 IME 会话。
      setPromptContent(restoredDraft.content);
      setPromptHistoryIndex(null);
      promptHistoryDraftRef.current = restoredDraft.content;
      setAttachments(restoredDraft.attachments);
      setAttachmentPickerKind(undefined);
      skillEditorRef.current?.replace(restoredDraft.content);
      setSettingsOverride(undefined);
      setComposerModeState(undefined);
      setActiveCommandIndex(0);
      setCommandMenuOpen(false);
      setFileMenuOpen(false);
      setFileMention(undefined);
      setFileQuery("");
      setReviewMenuMode(null);
      setCommandQuery("");
      setCommandSlashCommand(undefined);
    }
    // 路由相关请求结果不能写入刚激活的其他聊天。
    resetController(composerScopeChanged);
  }, [composerDraftBinding, composerScope, resetController, routeScope]);
  return {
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
    closeCommandMenu: useStableCallback(closeCommandMenu),
    closeFileMenu: useStableCallback(closeFileMenu),
    commandMenuId,
    commandMenuOpen,
    commandPending:
      loadingCommands && slashMenuOpen && menuItemCount === 0 && !/\s/u.test(commandQuery),
    commandSlashCommand,
    commandSurfaceRef,
    composerController,
    composerScope,
    connectionState,
    contextUsage,
    draftInputDisabled,
    filteredCommands,
    filteredSkills,
    fileMenuOpen,
    fileMention,
    fileQuery,
    fileSearchError: fileSearch.error,
    fileSearchPending: fileSearch.isPending,
    filePageActions: fileSearch.actions,
    fileSearchResults,
    handleAttachmentsChange,
    handlePromptChange: useStableCallback(handlePromptChange),
    isSubmitting,
    isCurrentSubmissionTarget,
    menuItemCount,
    mutationError,
    navigatePromptHistory: useStableCallback(navigatePromptHistory),
    pendingTask,
    composerMode,
    promptContent,
    promptSubmission,
    referenceProjectPath,
    replacePromptContent,
    reviewMenuMode,
    routeScope,
    selectedModel,
    selectedReasoningEffort,
    selectActiveFileReference,
    selectFileReference: useStableCallback(selectFileReference),
    setActiveCommandIndex,
    setAttachmentPickerKind,
    setAttachments,
    setCommandMenuOpen,
    setFileMenuOpen,
    setFileMention,
    setFileQuery,
    setCommandQuery,
    setCommandSlashCommand,
    setIsSubmitting,
    setMutationError,
    setPendingTaskState,
    setComposerModeState,
    setPromptContent,
    setPromptHistoryIndex,
    setReviewMenuMode,
    setSettingsOverride,
    setSubmittedTurnState,
    skillEditorRef,
    state,
    turnControlsDisabled,
  };
}
