import type { AgentTask } from "@codexly/protocol";
import type { QueryClient } from "@tanstack/react-query";
import { replaceProjectTaskInQueryCaches } from "@codexly/ui/core/project-task-cache";
export * from "@codexly/workbench/project-task-title";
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
