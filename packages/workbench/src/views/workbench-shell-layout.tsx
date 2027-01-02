import { parseProjectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { openProjectFileInNewWindow } from "../project-file-popup.js";
import { WorkbenchTaskScope } from "./task-interaction.js";
import { OpenSubagentContext } from "@codexly/ui/agent/subagent-group";
import { getWorkbenchLoadFailure } from "@codexly/frontend-core/workbench-load-failure";
import { WorkbenchDocumentWorkspace } from "./workbench-document-workspace.js";
import { useSplitInspectorBridge } from "@codexly/ui/core/split-inspector";
import { lazy, Suspense, useRef, type CSSProperties, type ReactNode } from "react";

import { Button } from "@codexly/ui/core/button";
import { WorkbenchLoadError } from "./workbench-load-error.js";
import { ProjectSidebar } from "./project-sidebar.js";
import { TaskTimeline } from "./task-timeline.js";
import { useNewChatPendingPrompt } from "../use-new-chat-pending-prompt.js";
import type { WorkbenchComposerHandle } from "../workbench-composer-contracts.js";
import type { WorkbenchHost, MainProps } from "../workbench-host.js";
import { WorkbenchPanelResizer } from "@codexly/ui/core/workbench-panel-resizer";
import {
  inspectorWidthLimits,
  resolveInspectorVisibility,
  sidebarOverlayQuery,
  sidebarWidthLimits,
} from "../workbench-panel-layout.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";
import { ActiveTaskWorkbench } from "./workbench-shell-active-task.js";
import { WorkbenchShellInspector } from "./workbench-shell-inspector.js";
import { fileDocumentId } from "@codexly/ui/core/workbench-inspector-documents";
import { TaskBoardView } from "./task-board-view.js";
import { WorkbenchShellHeader } from "./workbench-shell-header.js";
import { ScheduledTasksView } from "./scheduled-tasks-view.js";

const WorkbenchShellDialogs = lazy(() =>
  import("./workbench-shell-dialogs.js").then(({ WorkbenchShellDialogs }) => ({
    default: WorkbenchShellDialogs,
  })),
);

function Content({ children, label }: MainProps) {
  return (
    <main aria-label={label} className="flex min-h-0 min-w-0 flex-col bg-content">
      {children}
    </main>
  );
}

export function WorkbenchShellLayout({
  host,
  board,
  embedded = false,
  workspaceContent,
  composerDraftId,
  context,
  projectId,
  scheduled,
  taskId,
  temporary,
  todoId,
}: Readonly<{
  host: WorkbenchHost;
  board: boolean;
  embedded?: boolean;
  workspaceContent?: ReactNode;
  composerDraftId?: string;
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  scheduled: boolean;
  taskId?: string;
  temporary: boolean;
  todoId?: string;
}>) {
  const { Composer: WorkbenchComposer } = host;
  // 原生终端仅能连接本机工作树，不能用远端路径在本机拉起进程。
  const native = context.client.connectionId ? undefined : host.native;
  const Main = native?.Main ?? Content;
  const composerRef = useRef<WorkbenchComposerHandle>(null);
  const {
    beginNewChatSubmission,
    capabilities,
    client,
    codexEnabled,
    closeInspector,
    closeSidebar,
    draftSettings,
    error,
    fastModeAvailable,
    fastModeDefault,
    gitStatusQuery,
    globalSettings,
    globalSettingsQuery,
    handleNewChatSubmissionStateChange,
    handleNewTaskProjectChange,
    handleTaskCreated,
    handleTaskStarted,
    inspectorOpen,
    inspectorMaximumWidth,
    inspectorWidth,
    models,
    modelsQuery,
    newChatSubmissionStartedAt,
    openFileDiff,
    openFileReview,
    openMessageFileReference,
    openProjectFolder,
    pendingTaskSelection,
    projectDefaultsQuery,
    projectFolderOpenAvailable,
    projectFolderOpenDisabled,
    projectName,
    projectRoots,
    projectPath,
    projectTaskState,
    projects,
    requestNotificationPermission,
    retry,
    runtime,
    selectedRootId,
    openInspectorDocument,
    setGlobalSettingsSection,
    setSidebarOpen,
    setInspectorOpen,
    setInspectorWidth,
    setSidebarWidth,
    setSelectedRootId,
    sidebarConnectionState,
    sidebarOpen,
    sidebarWidth,
    skillsQuery,
    startingSnapshot,
    taskLaunchState,
    updateDraftSettings,
    updateProjectTaskDefaults,
    workbenchShellRef,
    t,
  } = context;
  const loadFailure = getWorkbenchLoadFailure({
    startup: error !== null,
    tasks: projectTaskState?.error != null,
    skills: codexEnabled && skillsQuery.error !== null,
    settings:
      codexEnabled &&
      ((capabilities?.runtime !== "acp" &&
        (modelsQuery.error !== null || (!temporary && projectDefaultsQuery.error !== null))) ||
        (taskId === undefined && globalSettingsQuery.error !== null)),
  });
  const { activePane, openSidebarDocument } = useSplitInspectorBridge(
    workbenchShellRef,
    openInspectorDocument,
  );
  const newChatSubmission = useNewChatPendingPrompt(
    JSON.stringify([projectId, todoId, composerDraftId, temporary]),
    beginNewChatSubmission,
  );
  const utilityView = board || scheduled;
  const inspectorVisible = !embedded && resolveInspectorVisibility(utilityView, inspectorOpen);
  return (
    <WorkbenchTaskScope
      access={runtime.writeAccess}
      projects={projects}
      projectId={projectId}
      taskId={workspaceContent === undefined ? taskId : undefined}
    >
      <div
        className="workbench-shell h-full min-h-0 overflow-hidden bg-window"
        data-embedded={embedded}
        data-inspector-open={inspectorVisible}
        data-sidebar-open={sidebarOpen}
        ref={workbenchShellRef}
        style={
          {
            "--inspector-open-width": `${String(inspectorWidth)}px`,
            "--sidebar-open-width": `${String(sidebarWidth)}px`,
          } as CSSProperties
        }
      >
        {!embedded ? (
          <>
            <ProjectSidebar
              connectionState={sidebarConnectionState}
              {...(native && {
                saveConversationExport: native.saveConversation,
                onPanelShortcut: (panel) => {
                  if (panel === "sidebar") setSidebarOpen((open) => !open);
                  else if (!utilityView) setInspectorOpen((open) => !open);
                },
              })}
              onClose={closeSidebar}
              onOpenFile={(file, kind) => {
                const target = parseProjectRouteId(file.projectId);
                if (window.matchMedia(sidebarOverlayQuery).matches) closeSidebar();
                // 右栏使用当前聊天的客户端。同名跨机文件必须在来源服务器的独立窗口中查看和编辑。
                if (
                  target.connectionId !==
                    parseProjectRouteId(activePane?.projectId ?? projectId).connectionId ||
                  (utilityView && target.connectionId)
                ) {
                  openProjectFileInNewWindow({
                    projectId: file.projectId,
                    reference: { lineNumber: null, path: file.path },
                    rootPath: file.rootPath,
                    onOpenSystemDefault: () => undefined,
                  });
                  return;
                }
                openSidebarDocument({
                  id: fileDocumentId(kind, `${target.projectId}:${file.rootPath}:${file.path}`),
                  kind,
                  projectId: target.projectId,
                  rootPath: file.rootPath,
                  reference: { lineNumber: null, path: file.path },
                });
              }}
              onOpenSettings={(section) => {
                setGlobalSettingsSection(section);
              }}
              projectId={activePane?.projectId ?? projectId}
              {...(activePane !== undefined
                ? activePane.taskId === undefined
                  ? {}
                  : { taskId: activePane.taskId }
                : taskId === undefined && pendingTaskSelection?.projectId === projectId
                  ? { taskId: pendingTaskSelection.taskId }
                  : taskId === undefined
                    ? {}
                    : { taskId })}
            />
            {sidebarOpen ? (
              <Button
                variant="ghost"
                aria-label={t("shell.closeSidebar")}
                className="workbench-sidebar-scrim"
                onClick={closeSidebar}
                type="button"
              />
            ) : null}
            {sidebarOpen ? (
              <WorkbenchPanelResizer
                direction={1}
                label={t("shell.resizeSidebar")}
                maximumWidth={sidebarWidthLimits.maximum}
                minimumWidth={sidebarWidthLimits.minimum}
                onResize={(width) => {
                  workbenchShellRef.current?.style.setProperty(
                    "--sidebar-open-width",
                    `${String(width)}px`,
                  );
                }}
                onResizeEnd={(width) => {
                  workbenchShellRef.current?.removeAttribute("data-resizing-panel");
                  setSidebarWidth(width);
                }}
                onResizeStart={() => {
                  workbenchShellRef.current?.setAttribute("data-resizing-panel", "sidebar");
                }}
                panel="sidebar"
                width={sidebarWidth}
              />
            ) : null}
          </>
        ) : null}
        {workspaceContent ?? (
          <Main
            enabled={!utilityView && !temporary && projectRoots.length > 0}
            projectId={projectId}
            rootId={selectedRootId}
            rootPath={projectPath}
            taskId={taskId}
            label={t(
              scheduled ? "scheduledTasks.title" : board ? "taskBoard.label" : "shell.timeline",
            )}
          >
            <WorkbenchShellHeader
              board={board}
              context={context}
              projectId={projectId}
              scheduled={scheduled}
              temporary={temporary}
              {...(taskId === undefined ? {} : { taskId })}
            />
            <WorkbenchDocumentWorkspace
              context={context}
              projectId={projectId}
              enabled={!utilityView}
            >
              {scheduled ? (
                <ScheduledTasksView
                  Composer={WorkbenchComposer}
                  context={context}
                  projectId={projectId}
                />
              ) : board ? (
                <TaskBoardView projectId={projectId} />
              ) : loadFailure !== undefined ? (
                <WorkbenchLoadError failure={loadFailure} onRetry={() => void retry()} />
              ) : taskId === undefined ? (
                <>
                  <TaskTimeline
                    onProjectChange={handleNewTaskProjectChange}
                    onSelectSuggestion={(prompt) => {
                      composerRef.current?.insertFollowup(prompt);
                    }}
                    projectId={projectId}
                    projects={projects}
                    pendingPrompt={newChatSubmission.pendingPrompt}
                    {...(temporary
                      ? { scopeName: t("shell.temporaryTask"), temporary: true as const }
                      : {})}
                    {...(newChatSubmissionStartedAt === undefined
                      ? {}
                      : { submissionStartedAt: newChatSubmissionStartedAt })}
                  />
                  <WorkbenchComposer
                    key={todoId === undefined ? "new-task" : `draft:${todoId}`}
                    {...(composerDraftId === undefined ? {} : { composerDraftId })}
                    capabilities={capabilities}
                    client={client}
                    composerRef={composerRef}
                    followUpBehavior={globalSettings?.followUpBehavior ?? "queue"}
                    fastModeAvailable={fastModeAvailable}
                    fastModeDefault={fastModeDefault}
                    {...(todoId === undefined ? {} : { initialTodoId: todoId })}
                    models={models}
                    modelsError={null}
                    modelsPending={
                      modelsQuery.isLoading ||
                      (!temporary && projectDefaultsQuery.isLoading) ||
                      globalSettingsQuery.isLoading
                    }
                    onSettingsChange={updateDraftSettings}
                    onFastModeChange={(enabled, settings) =>
                      updateProjectTaskDefaults(settings, enabled)
                    }
                    onOpenProjectPath={openProjectFolder}
                    onProjectRootChange={setSelectedRootId}
                    workspace={{
                      projectId,
                      rootPath: projectPath,
                      select: context.selectWorkspace,
                      client,
                    }}
                    onRequestNotificationPermission={requestNotificationPermission}
                    onDirectSubmission={newChatSubmission.onDirectSubmission}
                    onSubmissionFailed={newChatSubmission.onSubmissionFailed}
                    onSubmissionStateChange={handleNewChatSubmissionStateChange}
                    onTaskCreated={handleTaskCreated}
                    onTaskStarted={handleTaskStarted}
                    projectId={projectId}
                    projectName={projectName}
                    projectPath={projectPath}
                    projectPathOpenAvailable={projectFolderOpenAvailable}
                    projectPathOpenDisabled={projectFolderOpenDisabled}
                    projectRoots={projectRoots}
                    // 新建临时任务也必须禁用依赖 Project 根目录的命令。
                    projectToolsEnabled={!temporary}
                    selectedProjectRootId={selectedRootId ?? ""}
                    {...(gitStatusQuery.data === undefined
                      ? {}
                      : { gitStatus: gitStatusQuery.data })}
                    settings={draftSettings}
                    skills={skillsQuery.data?.data ?? []}
                  />
                </>
              ) : (
                <OpenSubagentContext value={context.openSubagent}>
                  <ActiveTaskWorkbench
                    Composer={WorkbenchComposer}
                    capabilities={capabilities}
                    client={client}
                    composerRef={composerRef}
                    fallbackSettings={draftSettings}
                    followUpBehavior={globalSettings?.followUpBehavior ?? "queue"}
                    fastModeAvailable={fastModeAvailable}
                    fastModeDefault={fastModeDefault}
                    models={models}
                    modelsError={modelsQuery.error}
                    modelsPending={modelsQuery.isLoading}
                    onRequestNotificationPermission={requestNotificationPermission}
                    onProjectTaskDefaultsChange={updateProjectTaskDefaults}
                    onOpenProjectPath={openProjectFolder}
                    onProjectRootChange={setSelectedRootId}
                    workspace={{
                      projectId,
                      rootPath: projectPath,
                      select: context.selectWorkspace,
                      client,
                    }}
                    onTaskStarted={handleTaskStarted}
                    projectId={projectId}
                    projectName={projectName}
                    projectPath={projectPath}
                    projectPathOpenAvailable={projectFolderOpenAvailable}
                    projectPathOpenDisabled={projectFolderOpenDisabled}
                    projectRoots={projectRoots}
                    projectToolsEnabled={!temporary}
                    selectedProjectRootId={selectedRootId ?? ""}
                    {...(gitStatusQuery.data === undefined
                      ? {}
                      : { gitStatus: gitStatusQuery.data })}
                    runtime={runtime}
                    skills={skillsQuery.data?.data ?? []}
                    startingSnapshot={startingSnapshot}
                    startingPrompt={taskLaunchState}
                    taskId={taskId}
                    onOpenFileDiff={openFileDiff}
                    onOpenSourceFile={openMessageFileReference}
                    onReviewFileChanges={openFileReview}
                  />
                </OpenSubagentContext>
              )}
            </WorkbenchDocumentWorkspace>
          </Main>
        )}

        {!embedded && !utilityView ? (
          <button
            aria-label={t("shell.closeInspector")}
            inert={!inspectorOpen}
            className="workbench-inspector-scrim"
            onClick={closeInspector}
            type="button"
          />
        ) : null}

        {inspectorVisible ? (
          <WorkbenchPanelResizer
            direction={-1}
            label={t("shell.resizeInspector")}
            maximumWidth={inspectorMaximumWidth}
            minimumWidth={inspectorWidthLimits.minimum}
            onResize={(width) => {
              workbenchShellRef.current?.style.setProperty(
                "--inspector-open-width",
                `${String(width)}px`,
              );
            }}
            onResizeEnd={(width) => {
              workbenchShellRef.current?.removeAttribute("data-resizing-panel");
              setInspectorWidth(width);
            }}
            onResizeStart={() => {
              workbenchShellRef.current?.setAttribute("data-resizing-panel", "inspector");
            }}
            panel="inspector"
            width={inspectorWidth}
          />
        ) : null}
        {workspaceContent === undefined && !utilityView ? (
          <WorkbenchShellInspector
            context={context}
            composerRef={composerRef}
            projectId={projectId}
            temporary={temporary}
            {...(taskId === undefined ? {} : { taskId })}
          />
        ) : null}
        {context.selectedSubagent !== null || context.taskRenameDialog !== null ? (
          <Suspense fallback={null}>
            <WorkbenchShellDialogs
              context={context}
              projectId={projectId}
              {...(taskId === undefined ? {} : { taskId })}
            />
          </Suspense>
        ) : null}
      </div>
    </WorkbenchTaskScope>
  );
}
