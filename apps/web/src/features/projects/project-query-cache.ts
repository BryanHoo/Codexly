import { listProjectTasksForSearch } from "@codexly/ui/core/sidebar-filtered-task-pages";
import type { CodexlyClient } from "@codexly/client";
import type { AgentTask } from "@codexly/protocol";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { PROJECT_TASK_SEARCH_SOURCE_KEY, codexlyClient } from "./project-query-contracts.js";
import { replaceProjectTaskInQueryCaches } from "@codexly/ui/core/project-task-cache";
import { i18n } from "../../i18n/i18n.js";
import { createTaskTitleCache } from "@codexly/ui/core/project-task-title-cache";
export const {
  updateNewTaskTitleFromSnapshotInTasks,
  updateNewTaskTitleFromSnapshotInInfiniteData,
  updateTaskTitleInProjectListCaches,
} = createTaskTitleCache(() => i18n.t("taskTitle.replying", { ns: "conversation" }));

export {
  flattenProjectTaskPages,
  upsertProjectTaskInInfiniteData,
  refreshStartedProjectTask,
  cacheCompletedProjectTask,
} from "@codexly/ui/core/sidebar-task-catalog-cache";
export { upsertProjectInPage, reorderProjectPage } from "@codexly/frontend-core/project-page";
export * from "@codexly/ui/core/project-task-cache";

export function cacheRenamedProjectTask(
  client: QueryClient,
  task: AgentTask,
  catalog: readonly AgentTask[],
) {
  replaceProjectTaskInQueryCaches(client, task, { catalog });
}

export function cachePinnedProjectTask(
  client: QueryClient,
  task: AgentTask,
  pinned: readonly AgentTask[],
) {
  replaceProjectTaskInQueryCaches(client, task, { pinned });
}

export {
  listProjectTasksForSearch,
  listPinnedProjectTasks,
  projectPinnedTasksQueryOptions,
} from "@codexly/ui/core/sidebar-filtered-task-pages";

export function projectTaskSearchSourceQueryOptions(
  projectId: string,
  enabled: boolean,
  client: Pick<CodexlyClient, "listTaskCatalog"> = codexlyClient,
) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => listProjectTasksForSearch(projectId, client, signal),
    queryKey: ["projects", projectId, "tasks", PROJECT_TASK_SEARCH_SOURCE_KEY] as const,
  });
}
