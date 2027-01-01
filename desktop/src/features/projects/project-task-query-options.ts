import type { AgentTaskPage } from "@/protocol/index.js";
import { archivedProjectTasksQueryOptions as sharedArchivedTasks, projectTasksInfiniteQueryOptions as sharedProjectTasks, taskSnapshotQueryOptions as sharedTaskSnapshot } from "@codexly/frontend-core";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import {
  ARCHIVED_TASK_PAGE_SIZE,
  PROJECT_TASK_PAGE_SIZE,
  nativeClient,
  type CodexlyReadClient,
  type CodexlyArchivedTaskClient,
  type CodexlySnapshotClient,
  type ProjectTaskInfiniteData,
} from "./project-query-contracts.js";

export function archivedProjectTasksQueryOptions(
  projectId: string,
  cursor: string | undefined,
  searchTerm: string,
  client: CodexlyArchivedTaskClient = nativeClient,
) {
  return queryOptions(sharedArchivedTasks(projectId, cursor, searchTerm, (signal) =>
    client.listTasks(
        projectId,
        {
          archived: true,
          ...(cursor === undefined ? {} : { cursor }),
          limit: ARCHIVED_TASK_PAGE_SIZE,
          ...(searchTerm.length === 0 ? {} : { searchTerm }),
        },
        { signal },
      ),
  ));
}

export function projectTasksInfiniteQueryOptions(
  projectId: string,
  client: CodexlyReadClient = nativeClient,
) {
  return infiniteQueryOptions<AgentTaskPage, Error, ProjectTaskInfiniteData, readonly ["projects", string, "tasks"], string | undefined>(sharedProjectTasks(projectId, (pageParam, signal) =>
    client.listTasks(
        projectId,
        {
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
          limit: PROJECT_TASK_PAGE_SIZE,
        },
        { signal },
      ),
  ));
}

export { completedTasksInfiniteQueryOptions } from "@codexly/ui/core/completed-task-pages";

export function taskSnapshotQueryOptions(
  projectId: string,
  taskId: string,
  client: CodexlySnapshotClient = nativeClient,
) {
  return queryOptions(sharedTaskSnapshot(projectId, taskId, (signal) => client.readTask(projectId, taskId, { signal, summary: true })));
}
