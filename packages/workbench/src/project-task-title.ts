import i18n from "i18next";
import { createTaskTitleCache } from "@codexly/ui/core/project-task-title-cache";
export const {
  updateNewTaskTitleFromSnapshotInTasks,
  updateNewTaskTitleFromSnapshotInInfiniteData,
  updateTaskTitleInProjectListCaches,
} = createTaskTitleCache(() => i18n.t("taskTitle.replying", { ns: "conversation" }));
