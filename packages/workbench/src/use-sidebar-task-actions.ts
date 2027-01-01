import { TEMPORARY_TASK_SCOPE_ID, type AgentTask } from "@codexly/protocol";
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
  taskRenameMutationOptions,
} from "./project-query-options.js";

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
  const [renamingTask, setRenamingTask] = useState<AgentTask | null>(null);
  const pin = useMutation(taskPinMutationOptions(client));
  const rename = useMutation(taskRenameMutationOptions(client));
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
      removeRetainedTaskRuntime(task.projectId, task.id);
      // 已确认删除或归档，路由跳转失败也要释放本视图的订阅，不能影响其他客户端。
      void client.unsubscribeTask(task.projectId, task.id).catch(() => undefined);

      // 永久删除保留分屏并打开新聊天，归档只关闭对应面板。单窗口回到同项目草稿。
      const handled = workspace?.dismiss(target, action === "delete" ? "new-chat" : "close");
      if (!handled && task.projectId === activeProjectId && task.id === activeTaskId) {
        await (task.projectId === TEMPORARY_TASK_SCOPE_ID
          ? navigate({ to: "/temporary" })
          : navigate({ params: { projectId: task.projectId }, to: "/p/$projectId" }));
      }
    });

  return {
    renamingTask,
    setRenamingTask,
    taskActionPending: pin.isPending || rename.isPending || archive.isPending || deletion.isPending,
    taskRenamePending: rename.isPending,
    pinTask: (task: AgentTask) =>
      run(() =>
        pin.mutateAsync({ pinned: !task.pinned, projectId: task.projectId, taskId: task.id }),
      ),
    renameTask: (task: AgentTask, title: string) =>
      run(async () => {
        await rename.mutateAsync({ projectId: task.projectId, taskId: task.id, title });
        setRenamingTask(null);
      }),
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
