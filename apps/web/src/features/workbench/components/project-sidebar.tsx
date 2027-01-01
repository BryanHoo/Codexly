import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { useSidebarTaskEngines } from "@codexly/ui/core/sidebar-task-visibility";
import { hasKeyboardBlockingDialog } from "@codexly/ui/core/keyboard-dialog-guard";
import { useSidebarDraftNavigation } from "@codexly/ui/core/split-draft-navigation";
import { Link, useNavigate } from "@tanstack/react-router";
import { TEMPORARY_TASK_SCOPE_ID, type Project } from "@codexly/protocol";
import { Send } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/i18n.js";
import { getPinnedTasks } from "@codexly/workbench/project-data";
import {
  useProjectActions,
  useProjectActivity,
  useProjectData,
  usePinnedProjectTasks,
} from "../../projects/project-context.js";
import { useProjectReordering } from "@codexly/workbench/use-project-reordering";
import { useSidebarTaskActions } from "@codexly/workbench/use-sidebar-task-actions";
import { useCloseMobileSidebar } from "../hooks/use-close-mobile-sidebar.js";
import {
  readExpandedProjectIds,
  resolveInitialExpandedProjectIds,
  writeExpandedProjectIds,
} from "@codexly/workbench/project-sidebar-preferences";
import type { ArchivedTaskScope } from "@codexly/workbench/views/archived-tasks-dialog";
import { ProjectSidebarTaskList } from "@codexly/workbench/views/project-sidebar-task-list";
import { TaskDeleteDialog } from "@codexly/workbench/views/task-delete-dialog";
import { SidebarSettingsButton } from "@codexly/workbench/views/project-sidebar-actions";
import { groupTasksByProjectId } from "@codexly/workbench/project-sidebar-state";
import { SidebarScheduledTasksLink } from "./sidebar-scheduled-tasks-link.js";
import { SidebarTaskBoardLink } from "./sidebar-task-board-link.js";
import { ProjectSidebarHeader } from "@codexly/workbench/views/project-sidebar-header";
import type { ProjectSidebarProps } from "@codexly/workbench/project-sidebar-props";
export { ProductBrand } from "@codexly/workbench/views/project-sidebar-header";
export * from "@codexly/workbench/views/project-sidebar-actions";
export * from "@codexly/workbench/project-sidebar-state";
export * from "@codexly/workbench/views/project-sidebar-task-row";
// 归档管理仅在打开时读取代码，普通任务导航保持轻量。
const KeyboardShortcutsDialog = lazy(() =>
  import("@codexly/workbench/views/keyboard-shortcuts-dialog").then((module) => ({
    default: module.KeyboardShortcutsDialog,
  })),
);
const ProjectSidebarDialogs = lazy(() =>
  import("./project-sidebar-dialogs.js").then((module) => ({
    default: module.ProjectSidebarDialogs,
  })),
);
const ArchivedTasksDialog = lazy(() =>
  import("@codexly/workbench/views/archived-tasks-dialog").then((module) => ({
    default: module.ArchivedTasksDialog,
  })),
);
const GlobalSearchDialog = lazy(() =>
  import("../../search/global-search-dialog.js").then((module) => ({
    default: module.GlobalSearchDialog,
  })),
);
const primaryActionClassName =
  "flex h-8 w-full items-center gap-2.5 rounded-control px-2.5 text-body-small font-medium text-foreground transition-colors hover:bg-control-hover group";
const primaryActionIconClassName =
  "size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground";
export function ProjectSidebar({
  appInfo,
  appUpdate,
  connectionState,
  onClose,
  onOpenSettings,
  onOpenFile,
  projectId,
  taskId,
}: ProjectSidebarProps) {
  const { t } = useTranslation("workbench");
  const { client, isPending, projects, projectTaskStates, tasks } = useProjectData();
  const {
    addProject,
    fetchNextProjectTaskPage,
    reorderProjects,
    removeProject,
    renameProject,
    setExpandedProjectTaskIds,
  } = useProjectActions();
  const { isProjectActionPending, isProjectOrderPending, isProjectAddPending, taskActivity } =
    useProjectActivity();
  const navigate = useNavigate();
  const sidebarRef = useRef<HTMLElement>(null);
  const closeOnMobile = useCloseMobileSidebar(sidebarRef, onClose);
  const [preferenceStorage] = useState(getDevicePreferenceStorage);
  const [initialSavedExpandedProjectIds] = useState(() =>
    readExpandedProjectIds(preferenceStorage),
  );
  const savedExpandedProjectIdsRef = useRef(initialSavedExpandedProjectIds);
  const hasInitializedProjectExpansionRef = useRef(projects.length > 0);
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() =>
    resolveInitialExpandedProjectIds(
      projects.map((project) => project.id),
      initialSavedExpandedProjectIds,
    ),
  );
  const expandedProjectsRef = useRef(expandedProjects);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>();
  const [searchState, setSearchState] = useState<"idle" | "open" | "closed">("idle");
  const [expandedTaskProjects, setExpandedTaskProjects] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [renamingProject, setRenamingProject] = useState<Project | null>(null);
  const [removingProject, setRemovingProject] = useState<Project | null>(null);
  const [archivedProject, setArchivedProject] = useState<ArchivedTaskScope | null>(null);
  const [projectPickerMode, setProjectPickerMode] = useState<"existing" | "create" | Project>();
  const taskActions = useSidebarTaskActions(projectId, taskId);
  const { renamingTask, setRenamingTask } = taskActions;
  const normalizedQuery = "";
  const taskSearch = { error: null, isPending: false };
  const agentFilter = useSidebarTaskEngines();
  const pinnedTaskQuery = usePinnedProjectTasks(agentFilter.enginesQuery);
  const tasksByProjectId = useMemo(() => groupTasksByProjectId(tasks), [tasks]);
  const pinnedTasks = useMemo(() => getPinnedTasks(pinnedTaskQuery.tasks), [pinnedTaskQuery.tasks]);
  const {
    activeProjectId: reorderingProjectId,
    announcement: projectOrderAnnouncement,
    getProjectReorderProps,
    orderedProjects,
  } = useProjectReordering({
    disabled: isProjectOrderPending,
    onReorder: reorderProjects,
    projects,
  });
  useEffect(() => {
    if (
      isPending ||
      projectId === undefined ||
      projectId === TEMPORARY_TASK_SCOPE_ID ||
      projects.some((project) => project.id === projectId)
    ) {
      return;
    }
    // 缓存提交后再修正已删除 Project 的路由，避免事件回调与 React Query 渲染竞态。
    const nextProject = projects[0];
    void (nextProject === undefined
      ? navigate({ replace: true, to: "/" })
      : navigate({ params: { projectId: nextProject.id }, replace: true, to: "/p/$projectId" }));
  }, [isPending, navigate, projectId, projects]);
  useEffect(() => {
    // 首次加载只展开第一个 Project；已有配置则恢复上次保存的文件夹形态。
    const projectIds = projects.map((project) => project.id);
    if (!hasInitializedProjectExpansionRef.current && projectIds.length > 0) {
      hasInitializedProjectExpansionRef.current = true;
      const initialExpandedProjectIds = resolveInitialExpandedProjectIds(
        projectIds,
        savedExpandedProjectIdsRef.current,
      );
      expandedProjectsRef.current = initialExpandedProjectIds;
      setExpandedProjects(initialExpandedProjectIds);
      return;
    }
    const availableProjectIds = new Set(projectIds);
    const currentExpandedProjectIds = expandedProjectsRef.current;
    const nextExpandedProjectIds = new Set(
      [...currentExpandedProjectIds].filter((expandedProjectId) =>
        availableProjectIds.has(expandedProjectId),
      ),
    );
    if (nextExpandedProjectIds.size !== currentExpandedProjectIds.size) {
      expandedProjectsRef.current = nextExpandedProjectIds;
      setExpandedProjects(nextExpandedProjectIds);
    }
  }, [projects]);
  useEffect(() => {
    // 展开的项目继续监听任务列表，切换页面后仍可接收定时任务等目录更新。
    setExpandedProjectTaskIds(expandedProjects);
  }, [expandedProjects, setExpandedProjectTaskIds]);

  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLocaleLowerCase() !== "f" ||
        !(event.metaKey || event.ctrlKey) ||
        sidebarRef.current?.getClientRects().length === 0 ||
        hasKeyboardBlockingDialog()
      ) {
        return;
      }
      event.preventDefault();
      setSearchState("open");
    };
    document.addEventListener("keydown", openSearch);
    return () => {
      document.removeEventListener("keydown", openSearch);
    };
  }, []);

  const updateExpandedProjects = useCallback(
    (update: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
      const nextExpandedProjectIds = update(expandedProjectsRef.current);
      expandedProjectsRef.current = nextExpandedProjectIds;
      savedExpandedProjectIdsRef.current = nextExpandedProjectIds;
      writeExpandedProjectIds(preferenceStorage, nextExpandedProjectIds);
      setExpandedProjects(nextExpandedProjectIds);
    },
    [preferenceStorage],
  );

  const toggleProject = (targetProjectId: string) => {
    // Project 名称只控制任务树展开形态，新聊天导航由独立的“+”入口负责。
    updateExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(targetProjectId)) {
        next.delete(targetProjectId);
      } else {
        next.add(targetProjectId);
      }
      return next;
    });
  };
  const addSelectedProject = async (rootPaths: readonly string[]) => {
    const project =
      typeof projectPickerMode === "object"
        ? await addProject(rootPaths, projectPickerMode.id)
        : await addProject(rootPaths);
    if (project !== undefined) {
      setProjectPickerMode(undefined);
      if (projectPickerMode === "create") await openProjectDraft(project.id);
    }
    return project !== undefined;
  };
  const { openDraft, onNewTaskClick } = useSidebarDraftNavigation(TEMPORARY_TASK_SCOPE_ID, (id) =>
    (id === TEMPORARY_TASK_SCOPE_ID
      ? navigate({ to: "/temporary" })
      : navigate({ params: { projectId: id }, to: "/p/$projectId" })
    ).then(closeOnMobile),
  );
  const openProjectDraft = async (targetProjectId: string) => {
    // 项目切换和新建入口都只打开 Project 草稿，首次提交后才展示真实 Task。
    updateExpandedProjects((current) =>
      current.has(targetProjectId) ? current : new Set([...current, targetProjectId]),
    );
    await openDraft(targetProjectId);
  };

  const closeProjectDialog = (targetProjectId: string) => {
    setArchivedProject(null);
    setRenamingProject(null);
    setRemovingProject(null);
    requestAnimationFrame(() => {
      document.getElementById(`project-actions-${targetProjectId}`)?.focus();
    });
  };

  const submitProjectRename = async (project: Project, name: string) => {
    if (await renameProject(project.id, name)) {
      closeProjectDialog(project.id);
    }
  };

  const confirmProjectRemoval = async (project: Project, permanent: boolean) => {
    const remainingProjects = await removeProject(project.id, permanent);
    if (remainingProjects === undefined) {
      return;
    }
    setRemovingProject(null);
  };
  return (
    <aside
      aria-label={t("sidebar.landmark")}
      className="workbench-sidebar z-30 grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)_auto] bg-sidebar shadow-divider"
      ref={sidebarRef}
    >
      <ProjectSidebarHeader
        onClose={onClose}
        onSearch={() => {
          setSearchState("open");
        }}
      ></ProjectSidebarHeader>

      <nav className="space-y-0.5 px-2" aria-label={t("sidebar.agentNavigation")}>
        <Link className={primaryActionClassName} to="/temporary" onClick={onNewTaskClick}>
          <Send className={primaryActionIconClassName} aria-hidden="true" />
          {t("sidebar.newTask")}
        </Link>
        <SidebarTaskBoardLink
          className={primaryActionClassName}
          iconClassName={primaryActionIconClassName}
          {...(projectId === undefined ? {} : { projectId })}
        />
      </nav>
      <ProjectSidebarTaskList
        exportTask={(task) =>
          import("../export-task-conversation.js").then(({ exportTaskConversation }) =>
            exportTaskConversation(client, task),
          )
        }
        onTaskNavigate={closeOnMobile}
        archiveTask={taskActions.archiveTask}
        deleteTask={taskActions.requestTaskDeletion}
        expandedProjects={expandedProjects}
        expandedTaskProjects={expandedTaskProjects}
        fetchNextProjectTaskPage={fetchNextProjectTaskPage}
        getProjectReorderProps={getProjectReorderProps}
        isPending={isPending}
        isProjectActionPending={isProjectActionPending}
        isProjectAddPending={isProjectAddPending}
        normalizedQuery={normalizedQuery}
        onOpenTemporaryDraft={() => void openDraft(TEMPORARY_TASK_SCOPE_ID)}
        onOpenProjectDraft={openProjectDraft}
        onOpenArchived={setArchivedProject}
        onOpenProjectPicker={setProjectPickerMode}
        onRemoveProject={(project) => {
          setRemovingProject(project);
        }}
        onRenameProject={(project) => {
          setRenamingProject(project);
        }}
        orderedProjects={orderedProjects}
        pinTask={taskActions.pinTask}
        pinnedTasks={pinnedTasks}
        {...(projectId === undefined ? {} : { projectId })}
        projectOrderAnnouncement={projectOrderAnnouncement}
        projectTaskStates={projectTaskStates}
        reorderingProjectId={reorderingProjectId}
        setExpandedTaskProjects={setExpandedTaskProjects}
        setRenamingTask={setRenamingTask}
        taskActionPending={taskActions.taskActionPending}
        taskActivity={taskActivity}
        {...(taskId === undefined ? {} : { taskId })}
        taskSearch={taskSearch}
        tasksByProjectId={tasksByProjectId}
        agentFilter={agentFilter}
        client={client}
        toggleProject={toggleProject}
      />

      <Suspense fallback={null}>
        {archivedProject === null ? null : (
          <ArchivedTasksDialog
            client={client}
            onClose={() => {
              closeProjectDialog(archivedProject.id);
            }}
            project={archivedProject}
          />
        )}
      </Suspense>

      {taskActions.deletingTask === null ? null : (
        <TaskDeleteDialog
          isPending={taskActions.isDeletePending}
          onClose={taskActions.closeTaskDeletion}
          onDelete={() => {
            void taskActions.confirmTaskDeletion();
          }}
          task={taskActions.deletingTask}
        />
      )}

      {projectPickerMode || removingProject || renamingProject || renamingTask ? (
        <Suspense fallback={null}>
          <ProjectSidebarDialogs
            client={client}
            isProjectActionPending={isProjectActionPending}
            isProjectAddPending={isProjectAddPending}
            projectPickerMode={projectPickerMode}
            onAddProject={addSelectedProject}
            onCloseProjectDialog={closeProjectDialog}
            onCloseProjectPicker={() => {
              if (!isProjectAddPending) setProjectPickerMode(undefined);
            }}
            onCloseTaskRename={() => {
              setRenamingTask(null);
            }}
            onRemoveProject={(project, permanent) => {
              void confirmProjectRemoval(project, permanent);
            }}
            onRenameProject={(project, name) => {
              void submitProjectRename(project, name);
            }}
            onRenameTask={(task, title) => {
              void taskActions.renameTask(task, title);
            }}
            removingProject={removingProject}
            renamingProject={renamingProject}
            renamingTask={renamingTask}
            taskRenamePending={taskActions.taskRenamePending}
          />
        </Suspense>
      ) : null}

      <div className="px-2">
        <SidebarSettingsButton
          {...appUpdate}
          {...(appInfo === undefined ? {} : { appInfo })}
          connectionState={connectionState}
          onOpenShortcuts={() => {
            setShortcutsOpen(true);
          }}
          onOpen={onOpenSettings}
        >
          <SidebarScheduledTasksLink {...(projectId === undefined ? {} : { projectId })} />
        </SidebarSettingsButton>
      </div>
      {shortcutsOpen !== undefined ? (
        <Suspense fallback={null}>
          <KeyboardShortcutsDialog
            onOpenChange={setShortcutsOpen}
            open={shortcutsOpen}
            platform="web"
          />
        </Suspense>
      ) : null}
      {searchState === "idle" ? null : (
        <Suspense fallback={null}>
          <GlobalSearchDialog
            client={client}
            onOpenFile={onOpenFile}
            onClose={() => {
              setSearchState("closed");
            }}
            open={searchState === "open"}
            projects={projects}
          />
        </Suspense>
      )}
    </aside>
  );
}
