import { PROJECT_PINNED_TASKS_KEY } from "@codexly/frontend-core/task-queries";
import type { AgentTask, AgentTurn } from "@codexly/protocol";
import {
  patchSidebarTaskCatalog,
  type ProjectTaskInfiniteData,
  type CatalogCacheClient,
} from "./sidebar-task-catalog-cache.js";

// 标题只读取用户和助手消息，不依赖两端对工具调用、推理内容的展示投影。
type TitleItem =
  Extract<AgentTurn["items"][number], { type: "message" }> | { type: string; role?: never };
type TaskTitleSnapshot = Pick<AgentTask, "projectId" | "id" | "title" | "updatedAt"> & {
  turns: readonly { items: readonly TitleItem[] }[];
};
type TaskTitleUpdateOptions = Readonly<{ assistantReplyStarted?: boolean }>;

export function createTaskTitleCache(replyingTitle: () => string) {
  function deriveStartedTaskTitle(
    snapshot: TaskTitleSnapshot,
    options: TaskTitleUpdateOptions = {},
  ): string | undefined {
    // 事件已确认助手开始回复时，无需等待下一份快照补齐助手消息。
    const hasAssistantReply =
      options.assistantReplyStarted === true ||
      snapshot.turns.some((turn) =>
        turn.items.some((item) => item.type === "message" && item.role === "assistant"),
      );
    if (!hasAssistantReply) {
      return undefined;
    }
    if (snapshot.title !== "新聊天") {
      return snapshot.title;
    }

    for (const turn of snapshot.turns) {
      for (const item of turn.items) {
        if (item.type !== "message" || item.role !== "user") {
          continue;
        }
        const firstLine = item.text.trim().split(/\r?\n/u)[0]?.trim();
        if (firstLine) {
          return firstLine;
        }
        const skillName = item.skills?.[0]?.name;
        if (skillName !== undefined) {
          return skillName;
        }
        const attachmentName = item.attachments?.[0]?.name;
        if (attachmentName !== undefined) {
          return attachmentName;
        }
      }
    }
    return replyingTitle();
  }

  function updateNewTaskTitleFromSnapshotInInfiniteData(
    currentData: ProjectTaskInfiniteData | undefined,
    snapshot: TaskTitleSnapshot,
    options: TaskTitleUpdateOptions = {},
  ): ProjectTaskInfiniteData | undefined {
    if (currentData === undefined) {
      return undefined;
    }
    const pages = currentData.pages.map((page) => {
      const data = updateNewTaskTitleFromSnapshotInTasks(page.data, snapshot, options);
      if (data === page.data) {
        return page;
      }
      return { ...page, data };
    });
    const hasChanged = pages.some((page, pageIndex) => page !== currentData.pages[pageIndex]);
    return hasChanged ? { ...currentData, pages } : currentData;
  }

  function updateNewTaskTitleFromSnapshotInTasks(
    currentTasks: readonly AgentTask[],
    snapshot: TaskTitleSnapshot,
    options: TaskTitleUpdateOptions = {},
  ): readonly AgentTask[] {
    const title = deriveStartedTaskTitle(snapshot, options);
    if (title === undefined) {
      return currentTasks;
    }
    const taskIndex = currentTasks.findIndex(
      (task) =>
        task.id === snapshot.id && task.projectId === snapshot.projectId && task.title === "新聊天",
    );
    if (taskIndex < 0) {
      return currentTasks;
    }
    return currentTasks.map((task, index) =>
      index === taskIndex ? { ...task, title, updatedAt: snapshot.updatedAt } : task,
    );
  }

  function updateTaskTitleInProjectListCaches(
    queryClient: CatalogCacheClient,
    snapshot: TaskTitleSnapshot,
    options: TaskTitleUpdateOptions,
  ) {
    patchSidebarTaskCatalog(queryClient, snapshot.projectId, (tasks) =>
      updateNewTaskTitleFromSnapshotInTasks(tasks, snapshot, options).map((task) =>
        task.id === snapshot.id ? { ...task, updatedAt: snapshot.updatedAt } : task,
      ),
    );
    queryClient.setQueryData<ProjectTaskInfiniteData>(
      ["projects", snapshot.projectId, "tasks"],
      (currentData) => updateNewTaskTitleFromSnapshotInInfiniteData(currentData, snapshot, options),
    );
    queryClient.setQueryData<readonly AgentTask[]>(
      ["projects", snapshot.projectId, "tasks", PROJECT_PINNED_TASKS_KEY],
      (currentTasks) =>
        currentTasks === undefined
          ? undefined
          : updateNewTaskTitleFromSnapshotInTasks(currentTasks, snapshot, options),
    );
  }

  return {
    updateNewTaskTitleFromSnapshotInTasks,
    updateNewTaskTitleFromSnapshotInInfiniteData,
    updateTaskTitleInProjectListCaches,
  };
}
