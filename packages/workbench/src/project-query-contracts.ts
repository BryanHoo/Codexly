import { createContext, useContext } from "react";
import { CodexlyClient, type CodexlyClientOptions } from "@codexly/client";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import type { AgentTaskPage, AgentTaskSnapshot } from "@codexly/protocol";
import type { InfiniteData } from "@tanstack/react-query";

export type { CodexlyClient };

// 每个渲染进程共用一个 SDK 实例。原生窗口只注入传输和资源地址，系统命令不进入业务接口。
export function createWorkbenchClient(options?: CodexlyClientOptions) {
  const client = new CodexlyClient(options);
  client.setProjectCapacityListener(notifyAcpProjectCapacity);
  return client;
}

let httpClient: CodexlyClient | undefined;

// 浏览器及独立预览共用默认 HTTP 客户端。已注入传输的工作台不创建第二个 SDK 实例。
export function getHttpClient() {
  return (httpClient ??= createWorkbenchClient());
}

export const WorkbenchClientContext = createContext<CodexlyClient | undefined>(undefined);
export function useWorkbenchClient() {
  return useContext(WorkbenchClientContext) ?? getHttpClient();
}

export type CodexlyReadClient = Pick<CodexlyClient, "listProjects" | "listTasks" | "readTask">;
export type CodexlyGlobalSearchClient = Pick<
  CodexlyClient,
  "searchTasks" | "searchTaskOccurrences"
>;
export type CodexlyArchivedTaskClient = Pick<
  CodexlyClient,
  "deleteTask" | "deleteArchivedTasks" | "listTasks" | "unarchiveTask"
>;
export type CodexlyAccessClient = Pick<
  CodexlyClient,
  "getAccessStatus" | "logoutAccess" | "pairAccess" | "subscribeUnauthorized"
>;
export type CodexlyGitStatusClient = Pick<CodexlyClient, "getProjectGitStatus">;
export type CodexlyGitHistoryClient = Pick<CodexlyClient, "getProjectGitHistory">;
export type CodexlyGitCommitReviewClient = Pick<
  CodexlyClient,
  "getProjectGitCommitFileDiff" | "getProjectGitCommitFiles"
>;
export type CodexlyFileTreeReadClient = Pick<CodexlyClient, "listProjectFiles">;
export type CodexlyFileTreeClient = Pick<
  CodexlyClient,
  "createProjectFile" | "deleteProjectFile" | "listProjectFiles" | "renameProjectFile"
>;
export type CodexlyProjectDirectoryClient = Pick<CodexlyClient, "listProjectDirectories">;
export type { CodexlyRuntimeClient } from "@codexly/client/runtime/project-runtime";
export type CodexlyAppUpdateClient = Pick<
  CodexlyClient,
  "getAppInfo" | "getAppUpdateProgress" | "installAppUpdate"
>;
export type CodexlySnapshotClient = Pick<CodexlyClient, "readTask">;

export {
  PROJECT_TASK_PAGE_SIZE,
  ARCHIVED_TASK_PAGE_SIZE,
  PROJECT_PINNED_TASKS_KEY,
  TASK_BOARD_COMPLETED_TASKS_QUERY_KEY,
  TASK_SNAPSHOT_GC_TIME_MS,
  taskQueueQueryKey,
} from "@codexly/frontend-core";

export type ProjectTaskInfiniteData = InfiniteData<AgentTaskPage, string | undefined>;
export type TaskTitleSnapshot = Pick<
  AgentTaskSnapshot,
  "id" | "projectId" | "title" | "turns" | "updatedAt"
>;
