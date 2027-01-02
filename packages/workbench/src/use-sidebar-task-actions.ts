import type { AgentTask } from "@codexly/protocol";
import { projectRouteId, getDraftRoute } from "@codexly/frontend-core/split-task-navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useSplitWorkspaceActions } from "@codexly/ui/core/split-workspace";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { removeRetainedTaskRuntime } from "@codexly/client/runtime/use-task-runtime";
import { useProjectActions, useProjectData } from "./views/project-context-state.js";
import {
  taskArchiveMutationOptions,
  taskDeleteMutationOptions,
  taskPinMutationOptions,
} from "./project-query-options.js";

import { useTaskRename } from "./use-task-rename.js";

export function useSidebarTaskActions(
  activeProjectId: string | undefined,
  activeTaskId: string | undefined,
) {
  const { client } = useProjectData();
  const { forgetTask } = useProjectActions();
  const navigate = useNavigate();
  const workspace = useSplitWorkspaceActions();
  const queryClient = useQueryClient();
  const [deletingTask, setDeletingTask] = useState<AgentTask | null>(null);
  const taskRename = useTaskRename(client);
  const pin = useMutation(taskPinMutationOptions(client));
  const archive = useMutation(taskArchiveMutationOptions(client));
  const deletion = useMutation(taskDeleteMutationOptions(client));
  const lock = useRef(createAsyncActionLock());
  const run = (action: () => Promise<unknown>) =>
    lock.current.run(action).catch(() => {
      // 根级 MutationCache 已展示错误；只有成功时关闭弹窗和释放订阅。
    });

  const remove = (task: AgentTask, action: "delete" | "archive") =>
    run(async () => {
      const target = { projectId: task.projectId, taskId: task.id };
      if (action === "delete") {
        await deletion.mutateAsync(target);
        setDeletingTask(null);
      } else {
        await archive.mutateAsync(target);
      }
      queryClient.removeQueries({
        exact: true,
        queryKey: ["projects", task.projectId, "tasks", task.id],
      });
      forgetTask(task.projectId, task.id);
      removeRetainedTaskRuntime(task.projectId, task.id, client.connectionId);

      // 永久删除保留分屏并打开新聊天，归档只关闭对应面板。单窗口回到同项目草稿。
      const projectId = projectRouteId(task.projectId, client.connectionId);
      const handled = workspace?.dismiss(
        { projectId, taskId: task.id },
        action === "delete" ? "new-chat" : "close",
      );
      if (!handled && task.projectId === activeProjectId && task.id === activeTaskId) {
        await navigate(getDraftRoute(projectId));
      }
    });

  return {
    taskRename,
    taskActionPending:
      pin.isPending ||
      taskRename.dialog?.isPending === true ||
      archive.isPending ||
      deletion.isPending,
    pinTask: (task: AgentTask) =>
      run(() =>
        pin.mutateAsync({ pinned: !task.pinned, projectId: task.projectId, taskId: task.id }),
      ),
    archiveTask: (task: AgentTask) => remove(task, "archive"),
    closeTaskDeletion: () => {
      if (!deletion.isPending) setDeletingTask(null);
    },
    confirmTaskDeletion: () =>
      deletingTask === null ? Promise.resolve() : remove(deletingTask, "delete"),
    deletingTask,
    isDeletePending: deletion.isPending,
    requestTaskDeletion: setDeletingTask,
  };
}
