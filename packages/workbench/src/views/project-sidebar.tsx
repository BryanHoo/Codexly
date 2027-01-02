import { useWorkbenchUpdates } from "./workbench-updates.js";
import { useServerConnections, ServerScope } from "./server-connections.js";
import { SidebarServer } from "./sidebar-server.js";
import {
  getDraftRoute,
  projectRouteId,
  parseProjectRouteId,
} from "@codexly/frontend-core/split-task-navigation";
import { getServerPreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { useSidebarTaskEngines } from "@codexly/ui/core/sidebar-task-visibility";
import { WorkbenchShortcuts } from "./workbench-shortcuts.js";
import { useSidebarDraftNavigation } from "@codexly/ui/core/split-draft-navigation";
import { Link, useNavigate } from "@tanstack/react-router";
import { TEMPORARY_TASK_SCOPE_ID, type Project } from "@codexly/protocol";
import { Send } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getPinnedTasks } from "../project-data.js";
import {
  useProjectActions,
  useProjectActivity,
  useProjectData,
  usePinnedProjectTasks,
} from "./project-context-state.js";
import { useProjectReordering } from "../use-project-reordering.js";
import { useSidebarTaskActions } from "../use-sidebar-task-actions.js";
import { useCloseMobileSidebar } from "../use-close-mobile-sidebar.js";
import {
  readExpandedProjectIds,
  resolveInitialExpandedProjectIds,
  writeExpandedProjectIds,
} from "../project-sidebar-preferences.js";
import type { ArchivedTaskScope } from "./archived-tasks-dialog.js";
import { ProjectSidebarTaskList } from "./project-sidebar-task-list.js";
import { TaskDeleteDialog } from "./task-delete-dialog.js";
import { SidebarSettingsButton } from "./project-sidebar-actions.js";
import { groupTasksByProjectId } from "../project-sidebar-state.js";
import { SidebarScheduledTasksLink } from "./sidebar-scheduled-tasks-link.js";
import { SidebarTaskBoardLink } from "./sidebar-task-board-link.js";
import { ProjectSidebarHeader } from "./project-sidebar-header.js";
import type { ProjectSidebarProps } from "../project-sidebar-props.js";

// 归档管理仅在打开时读取代码，普通任务导航保持轻量。
const KeyboardShortcutsDialog = lazy(() =>
  import("./keyboard-shortcuts-dialog.js").then((module) => ({
    default: module.KeyboardShortcutsDialog,
  })),
);
const ProjectSidebarDialogs = lazy(() =>
  import("./project-sidebar-dialogs.js").then((module) => ({
    default: module.ProjectSidebarDialogs,
  })),
);
const ArchivedTasksDialog = lazy(() =>
  import("./archived-tasks-dialog.js").then((module) => ({
    default: module.ArchivedTasksDialog,
  })),
);
const GlobalSearchDialog = lazy(() =>
  import("./global-search-dialog.js").then((module) => ({
    default: module.GlobalSearchDialog,
  })),
);
const primaryActionClassName =
  "flex h-8 w-full items-center gap-2.5 rounded-control px-2.5 text-body-small font-medium text-foreground transition-colors hover:bg-control-hover group";
const primaryActionIconClassName =
  "size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground";
export function ProjectSidebar({
  connectionState,
  onClose,
  onOpenSettings,
  onOpenFile,
  onPanelShortcut,
  saveConversationExport,
  projectId,
  taskId,
}: ProjectSidebarProps) {
  const {
    appInfoQuery: { data: appInfo },
    sidebar: appUpdate,
  } = useWorkbenchUpdates();
  const { t } = useTranslation("workbench");
  const { client, projects } = useProjectData();
  const servers = useServerConnections()?.servers ?? [];
  const route = parseProjectRouteId(projectId ?? "");
  const temporaryId = projectRouteId(TEMPORARY_TASK_SCOPE_ID, route.connectionId);
  const navigate = useNavigate();
  const sidebarRef = useRef<HTMLElement>(null);
  const closeOnMobile = useCloseMobileSidebar(sidebarRef, onClose);
  const [shortcutsOpen, setShortcutsOpen] = useState<boolean>();
  const [searchState, setSearchState] = useState<"idle" | "open" | "closed">("idle");
  const { openDraft, onNewTaskClick } = useSidebarDraftNavigation(temporaryId, (id) =>
    navigate(getDraftRoute(id)).then(closeOnMobile),
  );
  const renderProjects = (id?: string) => (
    <SidebarProjects
      grouped={servers.length > 0}
      {...(saveConversationExport && { saveConversationExport })}
      closeOnMobile={closeOnMobile}
      {...(route.connectionId === id && projectId !== undefined
        ? { projectId: route.projectId, ...(taskId === undefined ? {} : { taskId }) }
        : {})}
    />
  );
  return (
    <aside
      aria-label={t("sidebar.landmark")}
      className="workbench-sidebar z-30 grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)_auto] bg-sidebar shadow-divider"
      ref={sidebarRef}
    >
      <WorkbenchShortcuts
        onSearchTasks={() => {
          setSearchState("open");
        }}
        {...(onPanelShortcut && {
          // 浏览器拥有新窗口、设置等保留按键。只有宿主提供全局面板命令时才接管这些组合。
          onNewTask: () => void openDraft(temporaryId),
          onOpenSettings: () => {
            onOpenSettings("appearance");
          },
          onShowShortcuts: () => {
            setShortcutsOpen(true);
          },
          onToggleInspector: () => {
            onPanelShortcut("inspector");
          },
          onToggleSidebar: () => {
            onPanelShortcut("sidebar");
          },
        })}
      />
      <ProjectSidebarHeader
        onClose={onClose}
        onSearch={() => {
          setSearchState("open");
        }}
      />

      <nav className="space-y-0.5 px-2" aria-label={t("sidebar.agentNavigation")}>
        <Link
          className={primaryActionClassName}
          {...getDraftRoute(temporaryId)}
          onClick={onNewTaskClick}
        >
          <Send className={primaryActionIconClassName} aria-hidden="true" />
          {t("sidebar.newTask")}
        </Link>
        <SidebarTaskBoardLink
          className={primaryActionClassName}
          iconClassName={primaryActionIconClassName}
          {...(projectId === undefined ? {} : { projectId })}
        />
      </nav>
      {servers.length === 0 ? (
        renderProjects()
      ) : (
        <div className="min-h-0 min-w-0 divide-y divide-separator overflow-x-hidden overflow-y-auto overscroll-y-none py-1">
          <SidebarServer>{renderProjects()}</SidebarServer>
          {servers.map((server) => (
            <SidebarServer
              key={server.id}
              server={server}
              onSettings={() => {
                onOpenSettings("servers");
              }}
            >
              <ServerScope server={server}>{renderProjects(server.id)}</ServerScope>
            </SidebarServer>
          ))}
        </div>
      )}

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
            platform={onPanelShortcut ? "desktop" : "web"}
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

function SidebarProjects({
  grouped,
  projectId,
  taskId,
  saveConversationExport,
  closeOnMobile,
}: Pick<ProjectSidebarProps, "projectId" | "taskId" | "saveConversationExport"> & {
  grouped: boolean;
  closeOnMobile: () => void;
}) {
  const { client, error, isPending, projects, projectTaskStates, tasks } = useProjectData();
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
  const [preferenceStorage] = useState(() => getServerPreferenceStorage(client.connectionId));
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
  const [expandedTaskProjects, setExpandedTaskProjects] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [renamingProject, setRenamingProject] = useState<Project | null>(null);
  const [removingProject, setRemovingProject] = useState<Project | null>(null);
  const [archivedProject, setArchivedProject] = useState<ArchivedTaskScope | null>(null);
  const [projectPickerMode, setProjectPickerMode] = useState<"existing" | "create" | Project>();
  const taskActions = useSidebarTaskActions(projectId, taskId);
  const { taskRename } = taskActions;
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
      error ||
      projectId === undefined ||
      projectId === TEMPORARY_TASK_SCOPE_ID ||
      projects.some((project) => project.id === projectId)
    ) {
      return;
    }
    // 缓存提交后再修正已删除 Project 的路由，避免事件回调与 React Query 渲染竞态。
    const nextProject = projects[0];
    if (!nextProject && !client.connectionId) {
      void navigate({ replace: true, to: "/" });
      return;
    }
    void navigate({
      ...getDraftRoute(
        projectRouteId(nextProject?.id ?? TEMPORARY_TASK_SCOPE_ID, client.connectionId),
      ),
      replace: true,
    });
  }, [isPending, error, navigate, projectId, projects, client.connectionId]);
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
        ? await addProject(rootPaths, projectPickerMode)
        : await addProject(rootPaths);
    if (project !== undefined) {
      setProjectPickerMode(undefined);
      if (projectPickerMode === "create") await openProjectDraft(project.id);
    }
    return project !== undefined;
  };
  const { openDraft } = useSidebarDraftNavigation(TEMPORARY_TASK_SCOPE_ID, (id) =>
    navigate(getDraftRoute(projectRouteId(id, client.connectionId))).then(closeOnMobile),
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
      document
        .getElementById(`project-actions-${projectRouteId(targetProjectId, client.connectionId)}`)
        ?.focus();
    });
  };

  const submitProjectRename = async (project: Project, name: string) => {
    if (await renameProject(project, name)) {
      closeProjectDialog(project.id);
    }
  };

  const confirmProjectRemoval = async (project: Project, permanent: boolean) => {
    const remainingProjects = await removeProject(project, permanent);
    if (remainingProjects === undefined) {
      return;
    }
    setRemovingProject(null);
  };
  return (
    <>
      <ProjectSidebarTaskList
        grouped={grouped}
        exportTask={(task) =>
          import("../export-task-conversation.js").then(({ exportTaskConversation }) =>
            exportTaskConversation(client, task, saveConversationExport),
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
        setRenamingTask={taskRename.open}
        taskActionPending={taskActions.taskActionPending}
        taskActivity={taskActivity}
        {...(taskId === undefined ? {} : { taskId })}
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

      {projectPickerMode || removingProject || renamingProject || taskRename.dialog ? (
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
            onRemoveProject={(project, permanent) => {
              void confirmProjectRemoval(project, permanent);
            }}
            onRenameProject={(project, name) => {
              void submitProjectRename(project, name);
            }}
            removingProject={removingProject}
            renamingProject={renamingProject}
            taskRenameDialog={taskRename.dialog}
          />
        </Suspense>
      ) : null}
    </>
  );
}
