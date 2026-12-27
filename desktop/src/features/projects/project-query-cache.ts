import { i18n } from "../../i18n/i18n.js";
import { createTaskTitleCache } from "@codexly/ui/core/project-task-title-cache";
export const {
  updateNewTaskTitleFromSnapshotInTasks,
  updateNewTaskTitleFromSnapshotInInfiniteData,
  updateTaskTitleInProjectListCaches,
} = createTaskTitleCache(() => i18n.t("taskTitle.replying", { ns: "conversation" }));

export { flattenProjectTaskPages, upsertProjectTaskInInfiniteData, refreshStartedProjectTask, cacheCompletedProjectTask } from "@codexly/ui/core/sidebar-task-catalog-cache";
export { upsertProjectInPage, reorderProjectPage } from "@codexly/frontend-core/project-page";
export * from "@codexly/ui/core/project-task-cache";

export { listProjectTasksForSearch as listProjectTasksForTimeline, listPinnedProjectTasks, projectPinnedTasksQueryOptions } from "@codexly/ui/core/sidebar-filtered-task-pages";
