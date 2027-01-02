import { getDraftRoute, projectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { useTaskInteractionBlocked } from "./task-interaction.js";
import { WorkbenchInspectorToggle } from "@codexly/ui/core/workbench-inspector-toggle";
import { isRootGitProject } from "@codexly/frontend-core/project-git-availability";
import { useContext, useId } from "react";
import { SplitPaneContext } from "@codexly/ui/core/split-workspace";
import { SplitLayoutMenu } from "@codexly/ui/core/split-layout-menu";
import { SplitPaneControls } from "@codexly/ui/core/split-pane-controls";
import { WorkbenchNewTaskButton } from "@codexly/ui/core/workbench-new-task-button";
import { PanelLeft, Pencil } from "lucide-react";

import { Button } from "@codexly/ui/core/button";
import { Tooltip, TooltipContent, TooltipTrigger, TooltipLabel } from "@codexly/ui/core/tooltip";
import { ProjectQuickOpenMenu } from "./project-open-menu.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

export function WorkbenchShellHeader({
  board,
  context,
  projectId,
  scheduled,
  taskId,
  temporary,
}: Readonly<{
  board: boolean;
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  scheduled: boolean;
  taskId?: string;
  temporary: boolean;
}>) {
  const taskWriteBlocked = useTaskInteractionBlocked(projectId, taskId);
  const server = useServerScope();
  const pane = useContext(SplitPaneContext);
  const id = useId();
  const {
    globalSettings,
    gitStatusQuery,
    selectedRootPath,
    inspectorOpen,
    navigate,
    projectOpenCapabilitiesQuery,
    openProjectPath,
    projectOpenPending,
    closeInspector,
    setInspectorOpen,
    setSidebarOpen,
    openTaskRename,
    sidebarOpen: ownSidebarOpen,
    t,
    title,
    workbenchShellRef,
  } = context;
  const sidebarOpen = pane?.sidebarOpen ?? ownSidebarOpen;
  const utilityView = board || scheduled;
  const heading = scheduled ? t("scheduledTasks.title") : board ? t("taskBoard.title") : title;
  return (
    <header className="workbench-pane-header flex h-workbench-header shrink-0 items-center justify-between gap-3 bg-content px-2.5 sm:px-3">
      <div className="flex min-w-0 items-center gap-2">
        <Tooltip key={sidebarOpen ? "sidebar-open" : "sidebar-closed"}>
          <TooltipTrigger asChild>
            <Button
              aria-label={sidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")}
              id={!pane?.multiple ? "workbench-sidebar-toggle" : `${id}-sidebar-toggle`}
              onClick={() => {
                if (pane === null) setSidebarOpen((open) => !open);
                else pane.toggleSidebar();
              }}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <PanelLeft aria-hidden="true" className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {sidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")}
          </TooltipContent>
        </Tooltip>
        {server && (
          <TooltipLabel tip={server.address}>
            <span className="max-w-32 shrink-0 truncate text-label text-muted-foreground">
              {server.name}
            </span>
          </TooltipLabel>
        )}
        <h1 aria-label={heading} className="min-w-0 text-body-small font-semibold text-foreground">
          {taskId === undefined || utilityView ? (
            <span className="block truncate">{heading}</span>
          ) : (
            <Button
              aria-label={t("shell.renameTask", { title })}
              className="group max-w-full"
              contentAlign="start"
              size="row"
              disabled={taskWriteBlocked}
              id={!pane?.multiple ? "workbench-task-title-rename" : `${id}-task-title-rename`}
              onClick={(event) => {
                openTaskRename({ id: taskId, projectId, title }, event.currentTarget);
              }}
              type="button"
              variant="ghost"
            >
              <span className="truncate">{title}</span>
              <Pencil
                aria-hidden="true"
                className="workbench-rename-icon size-3 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
              />
            </Button>
          )}
        </h1>
      </div>
      {utilityView ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <WorkbenchNewTaskButton
            label={t("sidebar.newTask")}
            projectId={projectId}
            onNavigate={() => {
              void navigate(getDraftRoute(projectRouteId(projectId, server?.id)));
            }}
          />
          <SplitLayoutMenu
            labels={{
              chooseLayout: t("split.chooseLayout"),
              twoPanes: t("split.twoPanes"),
              threePanes: t("split.threePanes"),
              fourPanes: t("split.fourPanes"),
              auto: t("split.auto"),
              horizontal: t("split.horizontal"),
              vertical: t("split.vertical"),
              "main-left": t("split.main-left"),
              "main-top": t("split.main-top"),
              grid: t("split.grid"),
              presetHint: t("split.presetHint"),
              autoHint: t("split.autoHint"),
            }}
          />
          <ProjectQuickOpenMenu
            remote={
              !temporary && selectedRootPath && isRootGitProject(gitStatusQuery.data)
                ? { projectId, rootPath: selectedRootPath }
                : undefined
            }
            apps={projectOpenCapabilitiesQuery.data?.apps ?? []}
            className="hidden min-[360px]:flex"
            {...(globalSettings === undefined
              ? {}
              : {
                  defaultOpenAppId:
                    projectOpenCapabilitiesQuery.data?.apps.find(
                      (app) => app.id === globalSettings.defaultOpenAppId,
                    )?.id ?? null,
                })}
            hidden={false}
            isDetecting={!server && projectOpenCapabilitiesQuery.isPending}
            isPending={projectOpenPending}
            onSelect={openProjectPath}
          />
          <WorkbenchInspectorToggle
            className={inspectorOpen ? undefined : "workbench:hidden"}
            label={t(inspectorOpen ? "shell.collapseInspector" : "shell.expandInspector")}
            open={inspectorOpen}
            onClose={closeInspector}
            onOpen={() => {
              setInspectorOpen(true);
            }}
            shellRef={workbenchShellRef}
          />
          <SplitPaneControls
            closeLabel={t("split.close")}
            soloLabel={t("split.solo")}
            dragLabel={t("split.drag")}
            dragHint={t("split.dragHint")}
            draggingLabel={t("split.dragging")}
            dropLabel={t("split.drop")}
          />
        </div>
      )}
    </header>
  );
}
