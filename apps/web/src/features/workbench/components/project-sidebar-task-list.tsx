import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import type { TaskSessionClient } from "@codexly/workbench/copy-task-session-id";
import { MissingProjectFolder } from "@codexly/ui/core/missing-project-folder";
import {
  SidebarFilteredTaskPages,
  type SidebarTaskPageClient,
} from "@codexly/ui/core/sidebar-filtered-task-pages";
import type { SidebarTaskEngineFilter } from "@codexly/ui/core/sidebar-task-visibility";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { SidebarTaskPagination } from "@codexly/ui/core/sidebar-task-pagination";
import {
  SidebarTaskAgentFilter,
  SidebarTaskViewHeader,
  useSidebarTaskView,
} from "@codexly/ui/core/sidebar-task-view-toggle";
import { getSidebarActiveTasks } from "@codexly/frontend-core/sidebar-task-shortcuts";
import { SidebarTaskShortcuts } from "@codexly/ui/core/sidebar-task-shortcuts";
import { getProjectTaskStatuses } from "@codexly/frontend-core/project-task-status";
import { ProjectStatusIndicator } from "@codexly/ui/core/project-status-indicator";
import { TEMPORARY_TASK_SCOPE_ID, type AgentTask, type Project } from "@codexly/protocol";
import { Folder, FolderOpen, Plus } from "lucide-react";
import { lazy, Suspense, useMemo, useState, type Dispatch, type SetStateAction } from "react";

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import { getTaskActivity, type TaskActivityMap } from "@codexly/client/runtime/task-activity";
import { getProjectTaskPreview, PROJECT_TASK_PREVIEW_LIMIT } from "@codexly/workbench/project-data";
import type { ProjectTaskListState } from "../../projects/project-context.js";
import type { useProjectReordering } from "@codexly/workbench/use-project-reordering";
import {
  readTemporaryTasksExpanded,
  writeTemporaryTasksExpanded,
} from "@codexly/workbench/project-sidebar-preferences";
import { ProjectActions, ProjectPickerButton } from "./project-sidebar-actions.js";
import { ActiveTaskLink, TaskLink } from "@codexly/workbench/views/project-sidebar-task-row";
import { TemporaryTasksHeading } from "@codexly/workbench/views/temporary-tasks-heading";
import type { ArchivedTaskScope } from "@codexly/workbench/views/archived-tasks-dialog";

// 时间线仅在用户选择后加载，项目分组首屏不承担额外面板代码。
const ProjectSidebarTimeline = lazy(() =>
  import("@codexly/workbench/views/project-sidebar-timeline").then((module) => ({
    default: module.ProjectSidebarTimeline,
  })),
);

const EMPTY_PROJECT_TASKS: readonly AgentTask[] = [];

type ProjectSidebarTaskListProps = Readonly<{
  archiveTask: (task: AgentTask) => unknown;
  deleteTask: (task: AgentTask) => unknown;
  exportTask?: ((task: AgentTask) => Promise<string | null>) | undefined;
  expandedProjects: ReadonlySet<string>;
  expandedTaskProjects: ReadonlySet<string>;
  fetchNextProjectTaskPage: (projectId: string) => Promise<void>;
  getProjectReorderProps: ReturnType<typeof useProjectReordering>["getProjectReorderProps"];
  isPending: boolean;
  isProjectActionPending: boolean;
  isProjectAddPending: boolean;
  normalizedQuery: string;
  onOpenTemporaryDraft: () => void;
  onTaskNavigate?: () => void;
  onOpenProjectDraft: (projectId: string) => Promise<void>;
  onOpenArchived: (project: ArchivedTaskScope) => void;
  onOpenProjectPicker: (mode: "existing" | "create" | Project) => void;
  onRemoveProject: (project: Project) => void;
  onRenameProject: (project: Project) => void;
  orderedProjects: readonly Project[];
  pinTask: (task: AgentTask) => unknown;
  pinnedTasks: readonly AgentTask[];
  projectId?: string;
  projectOrderAnnouncement: string;
  projectTaskStates: ReadonlyMap<string, ProjectTaskListState>;
  reorderingProjectId: string | null;
  setExpandedTaskProjects: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setRenamingTask: Dispatch<SetStateAction<AgentTask | null>>;
  taskActionPending: boolean;
  taskActivity: TaskActivityMap;
  taskId?: string;
  taskSearch: Readonly<{ error: Error | null; isPending: boolean }>;
  tasksByProjectId: ReadonlyMap<string, readonly AgentTask[]>;
  agentFilter?: SidebarTaskEngineFilter;
  client: SidebarTaskPageClient & TaskSessionClient;
  toggleProject: (projectId: string) => void;
}>;

export function ProjectSidebarTaskList({
  archiveTask,
  deleteTask,
  exportTask,
  expandedProjects,
  expandedTaskProjects,
  fetchNextProjectTaskPage,
  getProjectReorderProps,
  isPending,
  isProjectActionPending,
  isProjectAddPending,
  normalizedQuery,
  onOpenTemporaryDraft,
  onTaskNavigate,
  onOpenProjectDraft: openProjectDraft,
  onOpenArchived,
  onOpenProjectPicker,
  onRemoveProject,
  onRenameProject,
  orderedProjects,
  pinTask,
  pinnedTasks,
  projectId,
  projectOrderAnnouncement,
  projectTaskStates,
  reorderingProjectId,
  setExpandedTaskProjects,
  setRenamingTask,
  taskActionPending,
  taskActivity,
  taskId,
  taskSearch,
  tasksByProjectId,
  agentFilter,
  client,
  toggleProject,
}: ProjectSidebarTaskListProps) {
  const { t } = useTranslation("workbench");
  // 临时任务与 Project 文件夹保持一致：标题控制列表可见性，“+”独立创建任务。
  const [preferenceStorage] = useState(getDevicePreferenceStorage);
  const [taskView, setTaskView] = useSidebarTaskView(preferenceStorage);
  const [temporaryTasksExpanded, setTemporaryTasksExpanded] = useState(() =>
    readTemporaryTasksExpanded(preferenceStorage),
  );
  // 项目元数据只索引一次，固定任务展示不重复扫描项目列表或额外请求。
  const projectsById = useMemo(
    () => new Map(orderedProjects.map((project) => [project.id, project])),
    [orderedProjects],
  );
  const activeTasks = useMemo(
    () =>
      getSidebarActiveTasks(
        taskActivity,
        new Set([TEMPORARY_TASK_SCOPE_ID, ...projectsById.keys()]),
      ),
    [taskActivity, projectsById],
  );
  const projectNameFor = (id: string) =>
    id === TEMPORARY_TASK_SCOPE_ID
      ? t("sidebar.temporaryTasks")
      : (projectsById.get(id)?.name ?? id);
  // 项目分组、固定入口与时间线共用同一任务行，状态、操作及分屏选中规则保持一致。
  const renderTask = (task: AgentTask, showProjectName = false) => {
    const activity = getTaskActivity(taskActivity, task.projectId, task.id);
    return (
      <TaskLink
        client={client}
        key={JSON.stringify([task.projectId, task.id])}
        active={task.projectId === projectId && task.id === taskId}
        attention={activity.attention}
        isActionPending={taskActionPending}
        isAwaitingApproval={activity.isAwaitingApproval}
        isRunning={activity.isRunning}
        onArchive={(task) => void archiveTask(task)}
        onDelete={(task) => void deleteTask(task)}
        onExport={exportTask}
        onPin={(task) => void pinTask(task)}
        onRename={setRenamingTask}
        {...(showProjectName ? { projectName: projectNameFor(task.projectId) } : {})}
        task={task}
      />
    );
  };
  const projectStatuses = useMemo(() => getProjectTaskStatuses(taskActivity), [taskActivity]);
  const engines = agentFilter?.enginesQuery;
  const paginationLabels = {
    exhausted: t("sidebar.expandExhausted"),
    more: t("sidebar.expand"),
    less: t("sidebar.collapse"),
    loading: t("sidebar.expandLoading"),
    retry: t("sidebar.expandRetry"),
  };
  const renderTaskBranch = (scopeId: string) => {
    const showAll = expandedTaskProjects.has(scopeId);
    const renderPage = (
      tasks: readonly AgentTask[],
      page: ProjectTaskListState | undefined,
      fetchNextPage: (scopeId: string) => Promise<void>,
    ) => {
      const preview = getProjectTaskPreview(tasks, showAll);
      const emptyLabel =
        normalizedQuery.length > 0
          ? "sidebar.noMatchingTasks"
          : scopeId === TEMPORARY_TASK_SCOPE_ID
            ? "sidebar.noTemporaryTasks"
            : "sidebar.noTasks";

      return (
        <>
          {preview.tasks.map((task) => renderTask(task))}
          {page?.isPending === true ? (
            <p className="px-2 py-1.5 text-meta text-subtle-foreground">
              {t("sidebar.taskLoading")}
            </p>
          ) : null}
          <SidebarTaskPagination
            expanded={showAll}
            fetchNextPage={fetchNextPage}
            hasExtraTasks={tasks.length > PROJECT_TASK_PREVIEW_LIMIT}
            hasNextPage={normalizedQuery.length === 0 && page?.hasNextPage === true}
            labels={paginationLabels}
            page={page}
            scopeId={scopeId}
            setExpandedScopes={setExpandedTaskProjects}
          />
          {tasks.length === 0 &&
          page?.isPending !== true &&
          page?.error == null &&
          (normalizedQuery.length === 0 || (!taskSearch.isPending && taskSearch.error === null)) ? (
            <p className="px-2 py-1.5 text-meta text-subtle-foreground">{t(emptyLabel)}</p>
          ) : null}
        </>
      );
    };

    // 默认页由项目数据提供。选定单个 Agent 时才挂载独立分页。
    return engines !== undefined &&
      agentFilter?.selectedEngine != null &&
      agentFilter.enabledEngines.size > 1 ? (
      <SidebarFilteredTaskPages client={client} engines={engines} scopeId={scopeId}>
        {({ tasks, page, fetchNextPage }) => renderPage(tasks, page, fetchNextPage)}
      </SidebarFilteredTaskPages>
    ) : (
      renderPage(
        tasksByProjectId.get(scopeId) ?? EMPTY_PROJECT_TASKS,
        projectTaskStates.get(scopeId),
        fetchNextProjectTaskPage,
      )
    );
  };

  return (
    <>
      {/* 限制项目区的固有宽度，长 Task 标题不能把右侧操作按钮推出 Sidebar。 */}
      <div className="flex min-h-0 min-w-0 flex-col overflow-hidden px-2 pt-2">
        <SidebarTaskShortcuts
          pinnedTasks={pinnedTasks}
          activeTasks={activeTasks.tasks}
          approvalCount={activeTasks.approvalCount}
          storage={preferenceStorage}
          mobileEnabled
          onNavigate={onTaskNavigate}
          labels={{
            pinned: t("sidebar.pinned"),
            active: t("sidebar.runningGroup"),
            approval: (count) => t("sidebar.approvalCount", { count }),
            showAll: (count) => t("sidebar.showAllTasks", { count }),
            close: t("sidebar.closeTaskList"),
          }}
          renderPinned={(task) => renderTask(task, true)}
          renderActive={(task) => (
            <ActiveTaskLink
              task={task}
              active={task.projectId === projectId && task.id === taskId}
              projectName={projectNameFor(task.projectId)}
            />
          )}
        />

        <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-labelledby="projects-title">
          <SidebarTaskViewHeader
            title={taskView === "timeline" ? t("sidebar.timeline.title") : t("sidebar.projects")}
            view={taskView}
            onChange={setTaskView}
            labels={{
              timeline: t("sidebar.timeline.showTimeline"),
              projects: t("sidebar.timeline.showProjects"),
            }}
          >
            {agentFilter === undefined ? null : (
              <SidebarTaskAgentFilter
                filter={{
                  ...agentFilter,
                  setSelectedEngine: (engine) => {
                    if (engine !== agentFilter.selectedEngine) {
                      setExpandedTaskProjects((current) => (current.size ? new Set() : current));
                      agentFilter.setSelectedEngine(engine);
                    }
                  },
                }}
                labels={{ filter: t("sidebar.filterByAgent"), allAgents: t("sidebar.allAgents") }}
              />
            )}
            <ProjectPickerButton disabled={isProjectAddPending} onOpen={onOpenProjectPicker} />
          </SidebarTaskViewHeader>

          {isPending && orderedProjects.length === 0 ? (
            <LoadingSkeleton className="px-2 py-1.5" label={t("sidebar.taskLoading")} />
          ) : null}
          {taskSearch.isPending ? (
            <p className="px-2 py-1.5 text-meta text-subtle-foreground">{t("sidebar.searchAll")}</p>
          ) : null}
          {taskSearch.error === null ? null : (
            <p className="px-2 py-1.5 text-meta leading-5 text-danger" role="alert">
              {t("sidebar.errorSearchTasks")}
            </p>
          )}
          <p aria-live="polite" className="sr-only">
            {projectOrderAnnouncement}
          </p>

          {taskView === "timeline" ? (
            <Suspense
              fallback={
                <p className="px-2 py-1.5 text-meta text-subtle-foreground">
                  {t("sidebar.taskLoading")}
                </p>
              }
            >
              <ProjectSidebarTimeline
                engines={engines}
                storage={preferenceStorage}
                renderTask={(task) => renderTask(task, true)}
                onNavigate={onTaskNavigate}
              />
            </Suspense>
          ) : (
            <div
              className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-none pb-3 contain-content"
              data-testid="project-tree-scroll"
            >
              <section className="min-w-0" aria-labelledby="temporary-tasks-title">
                <TemporaryTasksHeading
                  expanded={temporaryTasksExpanded}
                  onCreate={onOpenTemporaryDraft}
                  onOpenArchived={onOpenArchived}
                  onToggle={() => {
                    setTemporaryTasksExpanded((current) => {
                      const expanded = !current;
                      writeTemporaryTasksExpanded(preferenceStorage, expanded);
                      return expanded;
                    });
                  }}
                />
                {temporaryTasksExpanded ? (
                  <div className="min-w-0 space-y-0.5 pl-5" id="temporary-tasks-content">
                    {renderTaskBranch(TEMPORARY_TASK_SCOPE_ID)}
                  </div>
                ) : null}
              </section>
              {orderedProjects.map((project) => {
                const expanded = expandedProjects.has(project.id);

                return (
                  <div
                    className={`min-w-0 transition-[opacity,transform] ${
                      reorderingProjectId === project.id ? "relative z-10 opacity-80" : ""
                    }`}
                    data-project-reordering={reorderingProjectId === project.id ? "true" : "false"}
                    key={project.id}
                  >
                    <div className="group/project relative flex min-w-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        aria-expanded={expanded}
                        aria-label={t("sidebar.toggleProject", { project: project.name })}
                        className={`flex h-8 min-w-0 flex-1 touch-pan-y select-none items-center gap-2 rounded-control px-2 text-body-small font-medium transition-colors hover:bg-control-hover hover:text-foreground ${
                          reorderingProjectId === project.id
                            ? "cursor-grabbing bg-control-active text-foreground shadow-sm"
                            : expanded
                              ? "cursor-grab text-foreground"
                              : "cursor-grab text-muted-foreground"
                        }`}
                        contentAlign="start"
                        onClick={() => {
                          toggleProject(project.id);
                        }}
                        type="button"
                        {...getProjectReorderProps(project.id)}
                      >
                        {expanded ? (
                          <FolderOpen
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        ) : (
                          <Folder className="size-4 shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate">{project.name}</span>
                      </Button>
                      {expanded ? null : (
                        <ProjectStatusIndicator
                          hideOnMobile
                          status={projectStatuses.get(project.id)}
                          labels={{
                            completed: t("sidebar.taskComplete"),
                            approval: t("sidebar.taskApproval"),
                            input: t("sidebar.taskInput"),
                            running: t("sidebar.taskRunning"),
                          }}
                        />
                      )}
                      <ProjectActions
                        isPending={isProjectActionPending}
                        onRelink={onOpenProjectPicker}
                        onOpenArchived={onOpenArchived}
                        onRemove={(targetProject) => {
                          onRemoveProject(targetProject);
                        }}
                        onRename={(targetProject) => {
                          onRenameProject(targetProject);
                        }}
                        project={project}
                      />
                      {project.roots[0]?.missing ? (
                        <MissingProjectFolder
                          label={t("sidebar.missingProjectFolder", { path: project.roots[0].path })}
                          onClick={() => {
                            onOpenProjectPicker(project);
                          }}
                        />
                      ) : (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("sidebar.createInProject", { project: project.name })}
                              className="project-hover-action opacity-0 transition-[color,background-color,opacity] focus-visible:opacity-100 group-hover/project:opacity-100"
                              onClick={() => {
                                void openProjectDraft(project.id);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <Plus className="size-3.5" aria-hidden="true" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {t("sidebar.createInProject", { project: project.name })}
                          </TooltipContent>
                        </Tooltip>
                      )}
                    </div>

                    {expanded ? (
                      <div className="mt-0.5 min-w-0 space-y-0.5 pl-5">
                        {renderTaskBranch(project.id)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
