import { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";
import {
  getDraftRoute,
  getTaskRoute,
  parseProjectRouteId,
  projectRouteId,
  requestSplitTaskNavigation,
} from "@codexly/frontend-core/split-task-navigation";
import { useOpenSplitDraft } from "@codexly/ui/core/split-workspace";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getTaskActivity } from "@codexly/client/runtime/task-activity";
import { useCompletedTasks, useProjectActivity, useProjectData } from "./project-context-state.js";
import { useAllProjectTodos } from "@codexly/ui/core/project-todo-context";
import { groupTaskBoardTasks } from "../task-board-state.js";
import { TaskBoard } from "./task-board.js";
import { usePublishSource, useServerSources, type PublishSource } from "./server-sources.js";

function useBoardData(selectedProjectId: string | null) {
  const connectionId = useServerScope()?.id;
  const { client, projects, isPending } = useProjectData();
  const selected = selectedProjectId ? parseProjectRouteId(selectedProjectId) : null;
  const active = !selected || selected.connectionId === connectionId;
  const projectId = active && selected ? selected.projectId : null;
  const projectIds = useMemo(
    () => (active ? projects.map((project) => project.id) : []),
    [active, projects],
  );
  const todos = useAllProjectTodos(projectIds);
  const completed = useCompletedTasks(projectId, active && !isPending);
  const { taskActivity } = useProjectActivity();
  const groups = useMemo(
    () => groupTaskBoardTasks(taskActivity, projectId),
    [taskActivity, projectId],
  );
  const tasks = useMemo(() => {
    const busy = new Set(
      [...groups.approval, ...groups.running].map((task) => `${task.projectId}\u0000${task.id}`),
    );
    return completed.tasks.filter((task) => !busy.has(`${task.projectId}\u0000${task.id}`));
  }, [completed.tasks, groups]);
  useEffect(() => {
    if (completed.error !== null && active) {
      recordInternalWarning("task_board_completed_tasks_failed", completed.error, { projectId });
    }
  }, [completed.error, active, projectId]);
  return { client, projects, taskActivity, todos, groups, active, ...completed, tasks };
}

type BoardData = ReturnType<typeof useBoardData>;

function BoardSource({
  selectedProjectId,
  publish,
}: Readonly<{
  selectedProjectId: string | null;
  publish: PublishSource<BoardData>;
}>) {
  const value = useBoardData(selectedProjectId);
  usePublishSource(publish, value);
  return null;
}

export function TaskBoardContainer({ projectId }: Readonly<{ projectId: string }>) {
  const { t } = useTranslation("workbench");
  const navigate = useNavigate();
  const openSplitDraft = useOpenSplitDraft();
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const sources = useServerSources<BoardData>();
  const projects = sources.values.flatMap(({ connectionId, name, value }) => {
    const items = value.projects.map((project) => ({
      id: projectRouteId(project.id, connectionId),
      name: name ? `${name} · ${project.name}` : project.name,
    }));
    if (name)
      items.unshift({
        id: projectRouteId(TEMPORARY_TASK_SCOPE_ID, connectionId),
        name: `${name} · ${t("sidebar.temporaryTasks")}`,
      });
    return items;
  });
  const selected = projects.some((p) => p.id === selectedProjectId) ? selectedProjectId : null;
  const active = sources.values.filter(({ value }) => value.active);
  // 卡片、筛选与导航使用唯一的项目路由 ID。查询、待办正文与原生会话 ID 都保留原值。
  function combine<T extends { projectId: string }>(select: (data: BoardData) => readonly T[]) {
    return active.flatMap(({ connectionId, value }) =>
      select(value).map((item) =>
        connectionId ? { ...item, projectId: projectRouteId(item.projectId, connectionId) } : item,
      ),
    );
  }
  const findSource = (connectionId?: string) =>
    active.find((s) => s.connectionId === connectionId)?.value;
  const completed = combine((data) => data.tasks);
  if (active.length > 1)
    completed.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const current = parseProjectRouteId(projectId);
  const target =
    sources.selection === "all" ? current.connectionId : sources.values[0]?.connectionId;
  const draft =
    selected ??
    (current.connectionId === target ? projectId : projectRouteId(TEMPORARY_TASK_SCOPE_ID, target));

  return (
    <>
      {sources.render(<BoardSource selectedProjectId={selected} publish={sources.publish} />)}
      <TaskBoard
        serverFilter={sources.filter(() => {
          setSelectedProjectId(null);
        })}
        createDisabled={!findSource(parseProjectRouteId(draft).connectionId)}
        client={{
          readTaskSessionId: (routeId, taskId) => {
            const raw = parseProjectRouteId(routeId);
            return (
              findSource(raw.connectionId)?.client.readTaskSessionId(raw.projectId, taskId) ??
              Promise.resolve({ sessionId: null })
            );
          },
        }}
        approval={combine((data) => data.groups.approval)}
        completed={completed}
        completedError={active.some(({ value }) => value.error !== null)}
        hasNextCompletedPage={active.some(({ value }) => value.hasNextPage)}
        isCompletedPending={active.some(({ value }) => value.isPending)}
        isLoadingMoreCompleted={active.some(({ value }) => value.isFetchingNextPage)}
        isTaskUnviewed={(routeId, taskId) => {
          const raw = parseProjectRouteId(routeId);
          const source = findSource(raw.connectionId);
          return (
            !!source &&
            getTaskActivity(source.taskActivity, raw.projectId, taskId).attention === "completed"
          );
        }}
        onCreateTask={() => {
          if (!openSplitDraft(draft)) void navigate(getDraftRoute(draft));
        }}
        onLoadMoreCompleted={async () => {
          await Promise.all(
            active
              .filter(({ value }) => value.hasNextPage)
              .map(({ value }) => value.fetchNextPage()),
          );
        }}
        onOpenTask={(task) => {
          if (requestSplitTaskNavigation({ projectId: task.projectId, taskId: task.id })) return;
          void navigate(getTaskRoute(task.projectId, task.id));
        }}
        onOpenTodo={(todo) => {
          void navigate({
            params: { projectId: todo.projectId, todoId: todo.record.id },
            to: "/p/$projectId/todo/$todoId",
          });
        }}
        onProjectFilterChange={setSelectedProjectId}
        onRetryCompleted={() => {
          for (const { value } of active) if (value.error) void value.refetch();
        }}
        projects={projects}
        running={combine((data) => data.groups.running)}
        selectedProjectId={selected}
        todos={combine((data) => data.todos)}
      />
    </>
  );
}
