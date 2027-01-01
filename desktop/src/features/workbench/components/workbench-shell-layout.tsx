import { TaskBoardView } from "@codexly/workbench/views/task-board-view";
import { WorkbenchTaskScope } from "@codexly/workbench/views/task-interaction";
import { OpenSubagentContext } from "@codexly/ui/agent/subagent-group";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { WorkbenchDocumentWorkspace } from "@codexly/workbench/views/workbench-document-workspace";
import { useSplitInspectorBridge } from "@codexly/ui/core/split-inspector";
import type { ReactNode } from "react";
import { TerminalWorkbench } from "../../terminal/components/terminal-workbench.js";
import { lazy, Suspense, useRef, useState, type CSSProperties } from "react";
import { getWorkbenchLoadFailure } from "@codexly/frontend-core/workbench-load-failure";
import { WorkbenchLoadError } from "@codexly/workbench/views/workbench-load-error";
import { calculateUpdatePercentage } from "../../projects/app-update-query-options.js";
import { saveConversationExport } from "../../../platform/tauri/conversation-export.js";
import { ProjectSidebar } from "@codexly/workbench/views/project-sidebar";
import { TaskTimeline } from "@codexly/workbench/views/task-timeline";
import type { PendingPrompt } from "@codexly/workbench/views/pending-prompt";
import { WorkbenchComposer, type WorkbenchComposerHandle } from "./workbench-composer.js";
import { WorkbenchPanelResizer } from "@codexly/ui/core/workbench-panel-resizer";
import { inspectorWidthLimits, resolveInspectorVisibility } from "@codexly/workbench/workbench-panel-layout";
import { WorkbenchSidebarChrome } from "./workbench-sidebar-chrome.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";
import { ActiveTaskWorkbench } from "@codexly/workbench/views/workbench-shell-active-task";
import { WorkbenchShellInspector } from "./workbench-shell-inspector.js";
import { fileDocumentId } from "@codexly/ui/core/workbench-inspector-documents";
import { WorkbenchShellHeader } from "./workbench-shell-header.js";
import { LazyScheduledTasksContainer } from "./scheduled-tasks-lazy.js";

const WorkbenchShellDialogs = lazy(() =>
  import("./workbench-shell-dialogs.js").then(({ WorkbenchShellDialogs }) => ({ default: WorkbenchShellDialogs })),
);

export function WorkbenchShellLayout({
  board,
  embedded = false,
  workspaceContent,
  composerDraftId,
  context,
  todoId,
  projectId,
  scheduled,
  taskId,
  temporary,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  board: boolean;
  embedded?: boolean;
  workspaceContent?: ReactNode;
  composerDraftId?: string;
  todoId?: string;
  projectId: string;
  scheduled: boolean;
  taskId?: string;
  temporary: boolean;
}>) {
  const composerRef = useRef<WorkbenchComposerHandle>(null);
  const [newChatPromptState, setNewChatPromptState] = useState<{
    prompt: PendingPrompt | undefined;
    scope: string;
  }>();
  const newChatScope = `${projectId}:${todoId ?? "new"}:${String(temporary)}`;
  const newChatPrompt = newChatPromptState?.scope === newChatScope
    ? newChatPromptState.prompt
    : undefined;
  const {
    appInfoQuery,
    appUpdateMutation,
    beginNewChatSubmission,
    capabilities,
    client,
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
    projectFolderOpenDisabled,
    projectName,
    projectRoots,
    projectPath,
    projectTaskState,
    projects,
    retry,
    runtime,
    selectedRootId,
    openInspectorDocument,
    setGlobalSettingsSection,
    setInspectorOpen,
    setInspectorWidth,
    setSidebarOpen,
    setSidebarWidth,
    setSelectedRootId,
    sidebarConnectionState,
    sidebarOpen,
    sidebarWidth,
    skillsQuery,
    startingSnapshot,
    taskLaunchState,
    title,
    updateDraftSettings,
    updateProjectTaskDefaults,
    workbenchShellRef,
    t,
  } = context;
  const loadFailure = getWorkbenchLoadFailure({
    startup: error !== null,
    tasks: projectTaskState?.error != null,
    skills: skillsQuery.error !== null,
    settings:
      (capabilities?.runtime !== "acp" &&
        (modelsQuery.error !== null || (!temporary && projectDefaultsQuery.error !== null))) ||
      (taskId === undefined && globalSettingsQuery.error !== null),
  });
  const { activePane, openSidebarDocument } = useSplitInspectorBridge(workbenchShellRef, openInspectorDocument);
  const utilityView = board || scheduled;
  const viewTitle = scheduled
    ? t("scheduledTasks.title")
    : board
      ? t("taskBoard.title")
      : title;
  const inspectorVisible = resolveInspectorVisibility(utilityView, inspectorOpen);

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
        data-inspector-open={!embedded && inspectorVisible}
        data-sidebar-open={sidebarOpen}
        ref={workbenchShellRef}
        style={
          {
            "--inspector-open-width": `${String(inspectorWidth)}px`,
            "--sidebar-open-width": `${String(sidebarWidth)}px`,
          } as CSSProperties
        }
      >
        {!embedded ? <>
        <ProjectSidebar
          connectionState={sidebarConnectionState}
          appUpdate={{
            isUpdatePending: appUpdateMutation.isPending,
            onUpdate: (version, reportProgress) => appUpdateMutation.mutateAsync({
              version,
              onProgress: (progress) => reportProgress(calculateUpdatePercentage(progress)),
            }),
          }}
          {...(appInfoQuery.data === undefined ? {} : { appInfo: appInfoQuery.data })}
          onClose={closeSidebar}
          onOpenFile={(file, kind) => {
                if (window.matchMedia("(max-width: 760px)").matches) closeSidebar();
            openSidebarDocument({
              id: fileDocumentId(kind, `${file.projectId}:${file.rootPath}:${file.path}`),
              kind,
              projectId: file.projectId,
              rootPath: file.rootPath,
              reference: { lineNumber: null, path: file.path },
            });
          }}
          onOpenSettings={(section) => {
            setGlobalSettingsSection(section);
          }}
          saveConversationExport={saveConversationExport}
          onPanelShortcut={(panel) => {
            if (panel === "search") setSidebarOpen(true);
            else if (panel === "sidebar") setSidebarOpen((open) => !open);
            else if (!utilityView) setInspectorOpen((open) => !open);
          }}
          projectId={activePane?.projectId ?? projectId}
          {...(activePane !== undefined ? (activePane.taskId === undefined ? {} : { taskId: activePane.taskId }) : taskId === undefined && pendingTaskSelection?.projectId === projectId
            ? { taskId: pendingTaskSelection.taskId }
            : taskId === undefined
              ? {}
              : { taskId })}
        />
        <WorkbenchSidebarChrome
          closeLabel={t("shell.closeSidebar")}
          onClose={closeSidebar}
          onWidthChange={setSidebarWidth}
          open={sidebarOpen}
          resizeLabel={t("shell.resizeSidebar")}
          shellRef={workbenchShellRef}
          width={sidebarWidth}
        />
        </> : null}
        {workspaceContent ?? (
        <TerminalWorkbench
          label={t("shell.timeline")}
          enabled={!utilityView && !temporary && projectRoots.length > 0}
          projectId={projectId}
          rootId={selectedRootId}
          rootPath={projectPath}
          taskId={taskId}
        >
          <WorkbenchShellHeader
            context={context}
            projectId={projectId}
            {...(taskId === undefined ? {} : { taskId })}
            temporary={temporary}
            utilityView={utilityView}
            viewTitle={viewTitle}
          />
          <WorkbenchDocumentWorkspace context={context} projectId={projectId} enabled={!utilityView}>
          {scheduled ? (
            <Suspense fallback={<LoadingSkeleton variant="cards" className="flex-1 p-6" label={t("scheduledTasks.loading")} />}>
              <LazyScheduledTasksContainer
                context={context}
                projectId={projectId}
              />
            </Suspense>
          ) : loadFailure !== undefined ? (
            <WorkbenchLoadError failure={loadFailure} onRetry={() => void retry()} />
          ) : board ? (
            <TaskBoardView projectId={projectId} />
          ) : taskId === undefined ? (
            <>
              <TaskTimeline
                onProjectChange={handleNewTaskProjectChange}
                onSelectSuggestion={(prompt) => {
                  composerRef.current?.insertFollowup(prompt);
                }}
                projectId={projectId}
                projects={projects}
                {...(temporary ? { scopeName: t("shell.temporaryTask"), temporary: true as const } : {})}
                {...(newChatPrompt === undefined ? {} : { pendingPrompt: newChatPrompt })}
                {...(newChatSubmissionStartedAt === undefined
                  ? {}
                  : { submissionStartedAt: newChatSubmissionStartedAt })}
              />
              <WorkbenchComposer
                {...(composerDraftId === undefined ? {} : { composerDraftId })}
                key={todoId === undefined ? "new-task" : `draft:${todoId}`}
                capabilities={capabilities}
                client={client}
                composerRef={composerRef}
                followUpBehavior={globalSettings?.followUpBehavior ?? "queue"}
                {...(todoId === undefined ? {} : { initialTodoId: todoId })}
                fastModeAvailable={fastModeAvailable}
                fastModeDefault={fastModeDefault}
                models={models}
                modelsError={null}
                modelsPending={
                  modelsQuery.isLoading ||
                  (!temporary && projectDefaultsQuery.isPending) ||
                  globalSettingsQuery.isPending
                }
                onSettingsChange={updateDraftSettings}
                onFastModeChange={(enabled, settings) =>
                  updateProjectTaskDefaults(settings, enabled)
                }
                onOpenProjectPath={openProjectFolder}
                onProjectRootChange={setSelectedRootId}
                  workspace={{ projectId, rootPath: projectPath, select: context.selectWorkspace, client }}
                onDirectSubmission={(prompt) => {
                  beginNewChatSubmission();
                  setNewChatPromptState({ prompt, scope: newChatScope });
                }}
                onSubmissionFailed={() => setNewChatPromptState(undefined)}
                onSubmissionStateChange={handleNewChatSubmissionStateChange}
                onTaskCreated={handleTaskCreated}
                onTaskStarted={handleTaskStarted}
                projectId={projectId}
                projectName={projectName}
                projectPath={projectPath}
                projectPathOpenDisabled={projectFolderOpenDisabled}
                projectRoots={projectRoots}
                projectToolsEnabled={!temporary}
                selectedProjectRootId={selectedRootId ?? ""}
                {...(gitStatusQuery.data === undefined ? {} : { gitStatus: gitStatusQuery.data })}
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
                onProjectTaskDefaultsChange={updateProjectTaskDefaults}
                onOpenProjectPath={openProjectFolder}
                onProjectRootChange={setSelectedRootId}
                workspace={{ projectId, rootPath: projectPath, select: context.selectWorkspace, client }}
                onTaskStarted={handleTaskStarted}
                projectId={projectId}
                projectName={projectName}
                projectPath={projectPath}
                projectPathOpenDisabled={projectFolderOpenDisabled}
                projectRoots={projectRoots}
                projectToolsEnabled={!temporary}
                selectedProjectRootId={selectedRootId ?? ""}
                {...(gitStatusQuery.data === undefined ? {} : { gitStatus: gitStatusQuery.data })}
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
        </TerminalWorkbench>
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
        {!embedded && inspectorVisible ? (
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
          <WorkbenchShellInspector context={context} composerRef={composerRef}
            projectId={projectId} temporary={temporary}
            {...(taskId === undefined ? {} : { taskId })} />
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
