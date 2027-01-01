import { useEffect, useMemo, useRef, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CodexlyClient } from "@codexly/client";
import {
  createProjectRuntimeManager,
  type ProjectRuntimeManagerOptions,
} from "@codexly/client/runtime/project-runtime";
import { useProjectTaskActivitySync } from "@codexly/client/runtime/use-project-task-activity-sync";
import { patchTaskTitleCaches } from "@codexly/ui/core/task-title-cache";
import {
  invalidateSidebarTimelineRecent,
  refreshStartedProjectTask,
  cacheCompletedProjectTask,
} from "@codexly/ui/core/sidebar-task-catalog-cache";
import {
  invalidateTaskQueue,
  removeArchivedProjectTaskAndRefill,
} from "@codexly/ui/core/project-task-cache";
import {
  PROJECT_PINNED_TASKS_KEY,
  TASK_BOARD_COMPLETED_TASKS_QUERY_KEY,
} from "@codexly/frontend-core";
import { recordInternalWarning } from "@codexly/frontend-core/internal-diagnostics";
import { updateTaskTitleInProjectListCaches } from "./project-task-title.js";
import { useProjectGitActions } from "./project-git-status-coordinator.js";
import { createCachedProjectGitRuntimeHandlers } from "./project-git-runtime-handlers.js";

export type ProjectRuntimeOptions = Pick<
  ProjectRuntimeManagerOptions,
  "onVisibleDelta" | "onWarning" | "taskNotifier"
>;

export type ProjectRuntimeClient = Pick<
  CodexlyClient,
  | "getProjectGitStatus"
  | "subscribeWorkbenchChanges"
  | "getTaskActivities"
  | "acknowledgeTaskActivity"
  | "subscribeEvents"
  | "unsubscribeTask"
  | "readTask"
>;

// StrictMode 会在同一轮重放挂载。只销毁下一微任务仍未复用的实例，
// 否则首次清理会永久关停工作树刷新，并清空随后仍需使用的任务订阅。
function useDisposeOnUnmount(resource: { dispose(): void }) {
  const active = useRef<typeof resource | undefined>(undefined);
  useEffect(() => {
    active.current = resource;
    return () => {
      active.current = undefined;
      queueMicrotask(() => {
        if (active.current !== resource) resource.dispose();
      });
    };
  }, [resource]);
}

export function useProjectRuntime(
  client: ProjectRuntimeClient,
  selectedRootIdsRef: RefObject<ReadonlyMap<string, string>>,
  { taskNotifier, onWarning = recordInternalWarning, onVisibleDelta }: ProjectRuntimeOptions,
) {
  const queryClient = useQueryClient();
  const { gitStatusCoordinator, refreshProjectGitStatus } = useProjectGitActions(
    queryClient,
    client,
    onWarning,
  );
  const projectRuntime = useMemo(() => {
    const taskMetadataSyncs = new Map<string, Promise<void>>();
    return createProjectRuntimeManager(client, {
      onWarning,
      ...(onVisibleDelta === undefined ? {} : { onVisibleDelta }),
      ...(taskNotifier === undefined ? {} : { taskNotifier }),
      ...createCachedProjectGitRuntimeHandlers(
        gitStatusCoordinator,
        queryClient,
        () => selectedRootIdsRef.current,
      ),
      onQueueChanged(projectId, taskId) {
        void invalidateTaskQueue(queryClient, projectId, taskId);
      },
      onSkillsChanged(projectId) {
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: ["projects", projectId, "skills"],
        });
      },
      onTaskRemoved(projectId, taskId) {
        void removeArchivedProjectTaskAndRefill(queryClient, projectId, taskId);
        void queryClient.invalidateQueries({ queryKey: TASK_BOARD_COMPLETED_TASKS_QUERY_KEY });
        queryClient.removeQueries({
          exact: true,
          queryKey: ["projects", projectId, "tasks", taskId],
        });
      },
      onTaskTitleChanged(projectId, taskId, title) {
        patchTaskTitleCaches(queryClient, projectId, taskId, title);
        invalidateSidebarTimelineRecent(queryClient, projectId);
      },
      onTaskMetadataChanged(projectId, taskId, reason, updatedAt) {
        const syncTaskMetadata = async () => {
          if (reason === "turn_started") {
            const time = updatedAt ?? new Date().toISOString();
            return refreshStartedProjectTask(queryClient, projectId, taskId, time);
          }
          if (reason === "turn_completed" || reason === "native_notification") {
            // 终态先校准服务端列表顺序，再用 Task Snapshot 保证标题不会被旧列表覆盖。
            const tasks = ["projects", projectId, "tasks"];
            await Promise.all([
              queryClient.invalidateQueries({ exact: true, queryKey: tasks }),
              queryClient.invalidateQueries({ queryKey: ["global-search"], refetchType: "none" }),
              queryClient.invalidateQueries({ queryKey: [...tasks, "sidebar-filtered"] }),
              queryClient.invalidateQueries({
                exact: true,
                queryKey: ["projects", projectId, "tasks", "search-source"],
              }),
              queryClient.invalidateQueries({
                exact: true,
                queryKey: ["projects", projectId, "tasks", PROJECT_PINNED_TASKS_KEY],
              }),
              queryClient.invalidateQueries({ queryKey: TASK_BOARD_COMPLETED_TASKS_QUERY_KEY }),
            ]);
          }
          queryClient.removeQueries({
            exact: true,
            queryKey: ["projects", projectId, "tasks", taskId],
          });
          const response = await client.readTask(projectId, taskId, { summary: true });
          projectRuntime.reconcileTaskSnapshot(response);
          if (reason === "turn_completed" && response.snapshot.status === "idle") {
            await cacheCompletedProjectTask(queryClient, response.snapshot);
          }
          updateTaskTitleInProjectListCaches(queryClient, response.snapshot, {
            assistantReplyStarted: reason === "assistant_reply_started",
          });
        };
        const syncKey = `${projectId}\u0000${taskId}`;
        // 同一 Task 串行同步，避免 Turn 终态复用仍在进行的流式 Snapshot 请求。
        const sync = (taskMetadataSyncs.get(syncKey) ?? Promise.resolve())
          .catch(() => undefined)
          .then(syncTaskMetadata);
        taskMetadataSyncs.set(syncKey, sync);
        const clearCompletedSync = () => {
          if (taskMetadataSyncs.get(syncKey) === sync) {
            taskMetadataSyncs.delete(syncKey);
          }
        };
        void sync.then(clearCompletedSync, clearCompletedSync);
      },
    });
  }, [
    client,
    gitStatusCoordinator,
    queryClient,
    taskNotifier,
    onVisibleDelta,
    onWarning,
    selectedRootIdsRef,
  ]);

  useProjectTaskActivitySync(client, projectRuntime);
  useDisposeOnUnmount(gitStatusCoordinator);
  useDisposeOnUnmount(projectRuntime);
  return { gitStatusCoordinator, refreshProjectGitStatus, projectRuntime };
}
