import { AcpPlanPromptComposer } from "./acp-plan-prompt-composer.js";
import { AcpPlanWorkspace } from "@codexly/ui/core/acp-plan-workspace";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { AcpPlanScheduleFieldAdapter } from "./acp-plan-schedule-field.js";
import { useTranslation } from "../../i18n/i18n.js";
import { requestSplitTaskNavigation } from "@codexly/frontend-core/split-task-navigation";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type ScheduledTask,
  type ScheduledTaskInput,
  type ScheduledTaskPage,
  type ScheduledTaskSchedule,
} from "@codexly/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { CalendarClock } from "lucide-react";

import "./scheduled-tasks.css";
import type { useWorkbenchShellController } from "../workbench/components/workbench-shell-controller.js";
import { ScheduledTaskEditor } from "./components/scheduled-task-editor.js";
import { ScheduledTaskList } from "./components/scheduled-task-list.js";
import { scheduledTasksQueryOptions } from "./scheduled-task-sync.js";
import { notifyActionError } from "../notifications/action-notifications.js";

const queryKey = ["scheduled-tasks"] as const;
const emptyTasks: readonly ScheduledTask[] = [];
const noop = () => undefined;

function ExistingScheduledTasksContainer({
  context,
  projectId,
  temporary,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  temporary: boolean;
}>) {
  const queryClient = useQueryClient();
  const previewSchedule = useCallback(
    (schedule: ScheduledTaskSchedule) => context.client.previewScheduledTask(schedule),
    [context.client],
  );
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const tasksQuery = useQuery(scheduledTasksQueryOptions(context.client, queryClient));
  const tasks = tasksQuery.data?.data ?? emptyTasks;
  const selectedTask = creating ? undefined : tasks.find((task) => task.id === selectedId);
  const visibleTasks = useMemo(() => {
    const normalized = search.trim().toLocaleLowerCase();
    return normalized === ""
      ? tasks
      : tasks.filter((task) =>
          `${task.name}\n${task.projectName}`.toLocaleLowerCase().includes(normalized),
        );
  }, [search, tasks]);
  const applyTasks = (page: ScheduledTaskPage) => queryClient.setQueryData(queryKey, page);
  const saveMutation = useMutation({
    // 捕获模式由 Composer 展示保存错误，避免根级 MutationCache 再次通知。
    meta: { actionNotification: false },
    mutationFn: ({ taskId, ...input }: ScheduledTaskInput & { taskId?: string }) =>
      taskId === undefined
        ? context.client.createScheduledTask(input)
        : context.client.updateScheduledTask(taskId, input),
    onSuccess: (response) => {
      setSelectedId(response.task.id);
      setCreating(false);
      applyTasks(response.tasks);
    },
  });
  const deleteMutation = useMutation({
    mutationKey: ["scheduled-tasks", "delete"],
    mutationFn: (taskId: string) => context.client.deleteScheduledTask(taskId),
    onSuccess: (response, taskId) => {
      // 删除其他任务时保留当前编辑内容与新建草稿。
      setSelectedId((current) => (current === taskId ? undefined : current));
      applyTasks(response.tasks);
    },
  });
  const enabledMutation = useMutation({
    mutationKey: ["scheduled-tasks", "enabled"],
    mutationFn: ({ enabled, taskId }: { enabled: boolean; taskId: string }) =>
      context.client.setScheduledTaskEnabled(taskId, enabled),
    onSuccess: (response) => {
      applyTasks(response.tasks);
    },
  });
  const runMutation = useMutation({
    mutationKey: ["scheduled-tasks", "run"],
    mutationFn: (taskId: string) => context.client.runScheduledTaskNow(taskId),
    onSuccess: (response) => applyTasks(response.tasks),
  });
  const openRunMutation = useMutation({
    meta: { actionNotification: false },
    mutationFn: ({ runProjectId, taskId }: { runProjectId: string; taskId: string }) =>
      context.client.readNavigableTask(runProjectId, taskId),
    onError: notifyActionError,
    onSuccess: (response, { runProjectId, taskId }) => {
      if (response.task === null) {
        notifyActionError(context.t("scheduledTasks.runUnavailable"));
        return;
      }
      // 校验通过后预热快照，目标页面直接接管这次新读取的结果。
      queryClient.setQueryData(["projects", runProjectId, "tasks", taskId], response.task);
      if (requestSplitTaskNavigation({ projectId: runProjectId, taskId })) return;
      void context.navigate(
        runProjectId === TEMPORARY_TASK_SCOPE_ID
          ? { params: { taskId }, to: "/temporary/t/$taskId" }
          : { params: { projectId: runProjectId, taskId }, to: "/p/$projectId/t/$taskId" },
      );
    },
  });
  const changeProject = (nextProjectId: string) =>
    void context.navigate(
      nextProjectId === TEMPORARY_TASK_SCOPE_ID
        ? { to: "/temporary/scheduled" }
        : { params: { projectId: nextProjectId }, to: "/p/$projectId/scheduled" },
    );
  const composerProps = {
    capabilities: context.capabilities,
    client: context.client,
    fastModeAvailable: context.fastModeAvailable,
    fastModeDefault: context.fastModeDefault,
    followUpBehavior: context.globalSettings?.followUpBehavior ?? "queue",
    models: context.models,
    modelsError: context.modelsQuery.error,
    modelsPending: context.modelsQuery.isPending,
    onFastModeChange: noop,
    onOpenProjectPath: context.openProjectFolder,
    onProjectRootChange: context.setSelectedRootId,
    onRequestNotificationPermission: noop,
    onSettingsChange: noop,
    onTaskStarted: noop,
    projectId,
    projectName: context.projectName,
    projectPath: context.projectPath,
    projectPathOpenDisabled: context.projectFolderOpenDisabled,
    projectRoots: context.projectRoots,
    projectToolsEnabled: !temporary,
    selectedProjectRootId: context.selectedRootId ?? "",
    settings: context.draftSettings,
    skills: context.skillsQuery.data?.data ?? [],
  } as const;
  return (
    <div className="scheduled-tasks">
      <ScheduledTaskList
        canCreate={context.capabilities?.runtime !== "acp"}
        canToggle={context.capabilities?.runtime !== "acp"}
        {...(selectedTask === undefined ? {} : { activeId: selectedTask.id })}
        loading={tasksQuery.isPending}
        onDelete={deleteMutation.mutateAsync}
        onCreate={() => {
          setCreating(true);
          setSelectedId(undefined);
        }}
        onEnabledChange={(taskId, enabled) => {
          enabledMutation.mutate({ enabled, taskId });
        }}
        onSelect={(task) => {
          setCreating(false);
          setSelectedId(task.id);
          if (task.projectId !== projectId) changeProject(task.projectId);
        }}
        query={search}
        setQuery={setSearch}
        tasks={visibleTasks}
      />
      {creating || selectedTask !== undefined ? (
        <ScheduledTaskEditor
          key={selectedTask?.id ?? `new:${projectId}`}
          composerProps={composerProps}
          openingRun={openRunMutation.isPending}
          onOpenRun={(runProjectId, taskId) => {
            if (!openRunMutation.isPending) openRunMutation.mutate({ runProjectId, taskId });
          }}
          onProjectChange={changeProject}
          onPreview={previewSchedule}
          onRunNow={(id) => runMutation.mutateAsync(id).then(noop)}
          onSave={(taskId, input) =>
            saveMutation
              .mutateAsync({ ...input, ...(taskId === undefined ? {} : { taskId }) })
              .then(noop)
          }
          projectId={projectId}
          projects={context.projects}
          skills={context.skillsQuery.data?.data ?? []}
          {...(selectedTask === undefined ? {} : { task: selectedTask })}
        />
      ) : (
        <div className="scheduled-task-welcome">
          <CalendarClock aria-hidden="true" />
          <h2>{context.t("scheduledTasks.welcome")}</h2>
          <p>{context.t("scheduledTasks.welcomeHint")}</p>
          <span>{context.t("scheduledTasks.selectTask")}</span>
        </div>
      )}
    </div>
  );
}

// ACP 计划使用双端共享工作区。
export function ScheduledTasksContainer(
  props: Parameters<typeof ExistingScheduledTasksContainer>[0],
) {
  const { i18n } = useTranslation("workbench");
  const queryClient = useQueryClient();
  const { client } = props.context;
  const preview = useCallback(
    (schedule: ScheduledTaskSchedule) => client.previewScheduledTask(schedule),
    [client],
  );
  if (!props.context.capabilities)
    return <LoadingSkeleton label={props.context.t("scheduledTasks.loading")} />;
  if (props.context.capabilities.runtime !== "acp")
    return <ExistingScheduledTasksContainer {...props} />;
  return (
    <AcpPlanWorkspace
      client={props.context.client}
      projectId={props.projectId}
      projects={props.context.projects}
      language={i18n.resolvedLanguage ?? "zh-CN"}
      ScheduleField={AcpPlanScheduleFieldAdapter}
      preview={preview}
      renderPrompt={(prompt) => (
        <AcpPlanPromptComposer
          key={prompt.id}
          currentProjectId={props.projectId}
          context={props.context}
          {...prompt}
        />
      )}
      onOpenTask={async (runProjectId, taskId, signal) => {
        const response = await props.context.client.readNavigableTask(runProjectId, taskId, {
          signal,
        });
        if (signal.aborted) return;
        if (response.task === null)
          throw new Error(props.context.t("scheduledTasks.runUnavailable"));
        // 复用已核对归属及归档状态的快照，目标任务页可以继续原会话。
        queryClient.setQueryData(["projects", runProjectId, "tasks", taskId], response.task);
        if (requestSplitTaskNavigation({ projectId: runProjectId, taskId })) return;
        await props.context.navigate(
          runProjectId === TEMPORARY_TASK_SCOPE_ID
            ? { params: { taskId }, to: "/temporary/t/$taskId" }
            : { params: { projectId: runProjectId, taskId }, to: "/p/$projectId/t/$taskId" },
        );
      }}
    />
  );
}
