import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import type { ComposerWorkspace } from "@codexly/ui/core/composer-workspace";
import type {
  AgentContextUsage,
  AgentGoal,
  AgentModel,
  AgentReviewTarget,
  AgentSkill,
  AgentTaskSettings,
  ProjectFileSearchEntry,
  ProjectGitStatus,
  ProjectRoot,
} from "@codexly/protocol";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";

import type {
  PromptInputAttachment,
  PromptInputAttachmentKind,
  PromptInputMessage,
} from "@codexly/ui/agent/prompt-input";
import type { QueuedComposerPrompt } from "@codexly/ui/core/composer-queue-state";
import type { ComposerState, ComposerSubmitAction } from "./composer-state.js";
import type { PromptCommandItem } from "./prompt-command.js";
import type { PromptSkillContent } from "@codexly/frontend-core/prompt-content";
import type { PromptSkillEditorHandle } from "@codexly/ui/core/prompt-skill-editor";
import type { ComposerMode, WorkbenchComposerProps } from "./workbench-composer-contracts.js";
import type { ProjectTodoRecord } from "@codexly/ui/core/project-todo-store";

export type CommandAvailability = Readonly<{ available: boolean; reason?: string }>;

export type WorkbenchComposerViewProps = Readonly<{
  client: Pick<
    WorkbenchComposerProps["client"],
    "getProjectAttachmentUrl" | "getTaskAttachmentUrl"
  >;
  nativeDrop: WorkbenchComposerProps["nativeDrop"];
  terminal: WorkbenchComposerProps["terminal"];
  captureSubmitLabel: string | undefined;
  writeAccess?: TaskRuntimeView["writeAccess"];
  acp?: Pick<
    NonNullable<WorkbenchComposerProps["acp"]>,
    | "configOptions"
    | "controls"
    | "leadingControls"
    | "quotaControl"
    | "trailingControls"
    | "isBusy"
  >;
  engineControls?: ReactNode;
  generationRuntime?: TaskRuntimeView | undefined;
  promptOptimization?: ReactNode;
  asyncQuestions?: ReactNode;
  activeCommandIndex: number;
  activeCommandItemId: string | undefined;
  activeSettings: AgentTaskSettings | undefined;
  activeTurnId: string | undefined;
  attachments: readonly PromptInputAttachment[];
  attachmentsDisabled: boolean;
  baseBranches: readonly string[];
  canInterrupt: boolean;
  acpStop?: { pending: boolean; stopping: boolean };
  canSteer: boolean;
  canSubmit: boolean;
  captureMode: boolean;
  captureSubmitVisible: boolean;
  commandMenuId: string;
  commandMenuOpen: boolean;
  commandPending?: boolean;
  commandSurfaceRef: RefObject<HTMLDivElement | null>;
  composerMode: ComposerMode | undefined;
  composerScope: string;
  contextUsage: AgentContextUsage | null | undefined;
  creatingBranch: string | undefined;
  workspace?: ComposerWorkspace;
  draftInputDisabled: boolean;
  editingTodoId: string | undefined;
  editingQueueId?: string | undefined;
  editQueuedPrompt: (queuedPrompt: QueuedComposerPrompt) => void;
  filteredCommands: readonly PromptCommandItem[];
  filteredSkills: readonly AgentSkill[];
  fileMenuOpen: boolean;
  fileSearchError: Error | null;
  fileSearchPending: boolean;
  filePageActions: readonly { key: "previousPage" | "nextPage"; run: () => void }[];
  fileSearchResults: readonly ProjectFileSearchEntry[];
  fastModeAvailable: boolean;
  fastModeEnabled: boolean;
  footerVisible: boolean;
  getCommandAvailability: (command: PromptCommandItem) => CommandAvailability;
  gitStatus: ProjectGitStatus | undefined;
  goal: AgentGoal | null | undefined;
  hasComposerInput: boolean;
  isSubmitting: boolean;
  menuItemCount: number;
  moveQueuedPrompt: (queuedPromptId: string, offset: -1 | 1) => void;
  models: readonly AgentModel[];
  modelsPending: boolean;
  onAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  onBranchCreate: (branch: string) => Promise<boolean>;
  onBranchChange: (branch: string) => void;
  onExecuteCommand: (command: PromptCommandItem) => void;
  onExecuteReview: (target: AgentReviewTarget) => void;
  onFastModeChange: (enabled: boolean) => void;
  onInterrupt: () => void;
  onOpenProjectPath: () => void;
  onProjectRootChange: (rootId: string) => void;
  onOpenReviewBranches: () => void;
  onComposerModeRemove: () => void;
  onProjectTodoDelete: (todoId: string) => void;
  onProjectTodoRestore: (todoId: string) => void;
  onProjectTodoSave: () => void;
  onPromptChange: (
    content: PromptSkillContent,
    serializedText: string,
    cursorOffset: number,
  ) => void;
  onPromptHistoryNavigate: (direction: "next" | "previous") => boolean;
  onSelectActiveCommand: () => void;
  onSelectAttachmentKind: (kind: PromptInputAttachmentKind | "directory") => void;
  onSelectFileReference: (file: ProjectFileSearchEntry) => void;
  onSelectSkill: (skill: AgentSkill) => void;
  onSettingsChange: (
    settings: AgentTaskSettings,
    field: keyof AgentTaskSettings,
  ) => Promise<void> | void;
  onSubmit: (message: PromptInputMessage) => void;
  onViewError: (error: Error) => void;
  projectPath: string;
  projectPathOpenAvailable: boolean;
  projectPathOpenDisabled: boolean;
  projectRoots: readonly ProjectRoot[];
  projectToolsEnabled: boolean;
  projectId: string;
  projectName: string;
  projectTodos: readonly ProjectTodoRecord[];
  promptContent: PromptSkillContent;
  promptSubmissionText: string;
  queuedPrompts: readonly QueuedComposerPrompt[];
  removeQueuedPrompt: (queuedPromptId: string) => void;
  reviewMenuMode: "branches" | "scopes" | null;
  sandboxModeSelectable: boolean;
  selectedModel: AgentModel | undefined;
  selectedReasoningEffort: string | undefined;
  selectedProjectRootId: string;
  showDeploymentHostAttachments: boolean;
  setActiveCommandIndex: Dispatch<SetStateAction<number>>;
  skills: readonly AgentSkill[];
  skillEditorRef: RefObject<PromptSkillEditorHandle | null>;
  state: ComposerState;
  steerQueuedPrompt: (queuedPrompt: QueuedComposerPrompt) => void;
  submitAction: ComposerSubmitAction;
  switchingBranch: string | undefined;
  taskId: string | undefined;
  turnControlsDisabled: boolean;
}>;

export function resolveQueuedPromptSummary(
  queuedPrompt: QueuedComposerPrompt,
  attachmentSummary: string,
): string {
  return (
    queuedPrompt.text ||
    queuedPrompt.skills.map((skill) => `$${skill.name}`).join(" ") ||
    attachmentSummary
  );
}
