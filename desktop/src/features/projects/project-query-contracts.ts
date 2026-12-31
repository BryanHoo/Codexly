import type { QuestionClient } from "@codexly/ui/core/use-async-questions";
import type { NativeClient } from "@/platform/native-client-contract.js";
import type { AgentTaskPage, AgentTaskSnapshot } from "@/protocol/index.js";
import type { InfiniteData } from "@tanstack/react-query";

import { TauriApplicationClient } from "../../platform/tauri/application-client.js";

export type NativeReadClient = Pick<
  NativeClient,
  "queryCompletedTasks" | "listTaskCatalog" | "listProjects" | "listTasks" | "readTask" | "searchTasks" | "searchTaskOccurrences"
>;
export type NativeArchivedTaskClient = Pick<
  NativeClient,
  "deleteArchivedTasks" | "deleteTask" | "listTasks" | "unarchiveTask"
>;
export type NativeGitStatusClient = Pick<NativeClient, "getProjectGitStatus">;
export type NativeGitHistoryClient = Pick<NativeClient, "getProjectGitHistory">;
export type NativeGitCommitReviewClient = Pick<
  NativeClient,
  "getProjectGitCommitFileDiff" | "getProjectGitCommitFiles"
>;
export type NativeGitMutationClient = Pick<
  NativeClient,
  | "discardProjectChanges"
  | "commitProjectChanges"
  | "pushProjectCommits"
  | "createProjectBranch"
  | "createTaskWorktree"
  | "startWorktreeTask"
  | "generateCommitMessage"
  | "listProjectWorktrees"
  | "switchProjectBranch"
>;
export type NativeFileTreeReadClient = Pick<NativeClient, "listProjectFiles">;
export type NativeFileTreeClient = Pick<
  NativeClient,
  "createProjectFile" | "deleteProjectFile" | "listProjectFiles" | "renameProjectFile"
>;
export type NativeProjectFileSearchClient = Pick<
  NativeClient,
  "searchProjectFiles" | "stopProjectFileSearch"
>;
export type NativeProjectDirectoryClient = Pick<NativeClient, "listProjectDirectories">;
export type NativeHostAttachmentClient = Pick<
  NativeClient,
  "importHostAttachment" | "listHostFiles"
>;
export type NativeSourceFileClient = Pick<
  NativeClient,
  "cacheProjectImage" | "getProjectPdfFileUrl" | "openProject" | "readProjectSourceFile" | "readProjectTextFile" | "readProjectTextFileRevision" | "saveProjectTextFile"
>;
export type NativeProjectOpenClient = Pick<
  NativeClient,
  "getProjectOpenCapabilities" | "openProject"
>;
export type NativeRuntimeClient = Pick<
  NativeClient,
  "readTask" | "unsubscribeTask" | "subscribeEvents"
>;
export type NativeCapabilitiesClient = Pick<NativeClient, "getCapabilities">;
export type NativeModelsClient = Pick<NativeClient, "listModels">;
export type NativeAppUpdateClient = Pick<NativeClient, "getDesktopAppInfo" | "installDesktopUpdate">;
export type NativeDiagnosticsClient = Pick<NativeClient, "exportDiagnostics">;
export type NativeSkillsClient = Pick<NativeClient, "listSkills">;
export type NativeSettingsClient = Pick<
  NativeClient,
  | "getApplicationPreferences"
  | "patchApplicationPreferences"
  | "getGlobalSettings"
  | "getProjectDefaults"
  | "updateGlobalSettings"
  | "updateProjectDefaults"
  | "updateTaskSettings"
  | "updateTaskSettingsAndDefaults"
>;
export type NativeMutationClient = Pick<
  NativeClient,
  | "addQueuedSubmission"
  | "addProject"
  | "createProjectDirectory"
  | "archiveTask"
  | "compactTask"
  | "clearTaskGoal"
  | "deleteArchivedTasks"
  | "deleteTask"
  | "deleteQueuedSubmission"
  | "forkTask"
  | "interruptTurn"
  | "importHostAttachment"
  | "getProjectAttachmentUrl"
  | "getTaskAttachmentUrl"
  | "listHostFiles"
  | "listQueuedSubmissions"
  | "openTaskAttachment"
  | "pinTask"
  | "removeProject"
  | "renameProject"
  | "renameTask"
  | "reorderQueuedSubmissions"
  | "updateQueuedSubmission"
  | "reorderProjects"
  | "startQueuedSubmission"
  | "startTurn"
  | "submitTask"
  | "steerTurn"
  | "uploadAttachment"
  | "unarchiveTask"
  | "updateTaskGoal"
>;
export type NativePendingRequestClient = Pick<NativeClient, "resolvePendingRequest">;
export type NativeWorkbenchClient = QuestionClient & Partial<Pick<NativeClient, "cancelAcpBackground">> & Pick<NativeClient, "getTaskActivities" | "acknowledgeTaskActivity" | "subscribeWorkbenchChanges" | "readNavigableTask" | "subscribeAcpPlans" | "readAcpPlanHistory" | "listAcpPlans" | "readAcpPlan" | "saveAcpPlan" | "runAcpPlan" | "deleteAcpPlan" | "stageAcpPlanAttachment"> & NativeReadClient &
  NativeScheduledTaskClient &
  NativeGitStatusClient &
  NativeGitHistoryClient &
  NativeGitCommitReviewClient &
  NativeGitMutationClient &
  NativeFileTreeClient &
  NativeProjectFileSearchClient &
  NativeProjectDirectoryClient &
  NativeProjectOpenClient &
  NativeRuntimeClient &
  NativeMutationClient &
  NativePendingRequestClient &
  NativeCapabilitiesClient &
  NativeModelsClient &
  NativeAppUpdateClient &
  NativeDiagnosticsClient &
  NativeSkillsClient &
  NativeSettingsClient &
  NativeSourceFileClient;
export type NativeSnapshotClient = Pick<NativeClient, "readTask">;
export type NativeScheduledTaskClient = Pick<
  NativeClient,
  | "previewAcpConfig"
  | "previewScheduledTask"
>;

export { PROJECT_TASK_PAGE_SIZE, ARCHIVED_TASK_PAGE_SIZE, PROJECT_PINNED_TASKS_KEY, TASK_BOARD_COMPLETED_TASKS_QUERY_KEY, TASK_SNAPSHOT_GC_TIME_MS, taskQueueQueryKey } from "@codexly/frontend-core";

export const nativeClient = new TauriApplicationClient();

export type ProjectTaskInfiniteData = InfiniteData<AgentTaskPage, string | undefined>;
export type TaskTitleSnapshot = Pick<
  AgentTaskSnapshot,
  "id" | "projectId" | "title" | "turns" | "updatedAt"
>;
export type TaskTitleUpdateOptions = Readonly<{
  assistantReplyStarted?: boolean;
}>;
