import { parseProjectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { useServerConnections, ServerScope } from "./server-connections.js";
import { Button } from "@codexly/ui/core/button";
import { useTranslation } from "react-i18next";
import { WorkbenchSettingsPage } from "./workbench-settings-page.js";
import { WorkbenchUpdatesProvider } from "./workbench-updates.js";
import {
  ROUTE_SPLIT_DRAFT_ID,
  type SplitPaneIdentity,
} from "@codexly/frontend-core/split-workspace";
import { SplitTaskInteractionProvider } from "./task-interaction.js";
import { SplitInspectorProvider } from "@codexly/ui/core/split-inspector";
import {
  WorkbenchAgentSetup,
  useWorkbenchNeedsAgentSetup,
} from "@codexly/ui/core/workbench-agent-setup";
import i18n from "i18next";
import {
  AcpComposerSettingsContext,
  useOpenAcpSetupSettings,
} from "@codexly/ui/core/acp-composer-settings";
import {
  SplitWorkspaceProvider,
  SplitWorkspaceGrid,
  useSplitWorkspaceState,
  SplitPaneContext,
} from "@codexly/ui/core/split-workspace";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { useCallback, useContext, memo } from "react";
import { useWorkbenchShellController } from "./workbench-shell-controller.js";
import { WorkbenchShellLayout } from "./workbench-shell-layout.js";
import type { WorkbenchShellProps } from "../workbench-shell-contracts.js";
import type { WorkbenchHost } from "../workbench-host.js";
import { useWorkbenchShellRuntime } from "./workbench-shell-runtime.js";

function WorkbenchShellContent({
  host,
  board = false,
  projectId,
  scheduled = false,
  taskId,
  temporary = false,
  todoId,
}: WorkbenchShellProps & { host: WorkbenchHost }) {
  const taskScope = taskId === undefined ? { projectId } : { projectId, taskId };
  const workspace = useSplitWorkspaceState();
  if (workspace === null) throw new Error("Missing split workspace provider");
  const workspaceOnly = workspace.panes.length > 0;
  // 外层保留本机的设置、更新和侧栏。远端项目与任务只能交给已选中的宿主读取。
  const remote = !!parseProjectRouteId(projectId).connectionId;
  const localScope = remote
    ? { projectId: TEMPORARY_TASK_SCOPE_ID, temporary: true }
    : { ...taskScope, temporary };
  const shell = useWorkbenchShellRuntime({ ...localScope, workspaceOnly });
  const context = useWorkbenchShellController(shell, localScope);
  const needsAgentSetup = useWorkbenchNeedsAgentSetup(
    context.capabilities?.runtime === "acp" &&
      !board &&
      !scheduled &&
      !workspace.panes.some((pane) => parseProjectRouteId(pane.projectId).connectionId),
  );
  const setSidebarOpen = context.setSidebarOpen;
  const setGlobalSettingsSection = context.setGlobalSettingsSection;
  const openAcpSettings = useCallback(() => {
    setGlobalSettingsSection("acp");
  }, [setGlobalSettingsSection]);
  useOpenAcpSetupSettings(openAcpSettings);
  const toggleSidebar = useCallback(() => {
    setSidebarOpen((open) => !open);
  }, [setSidebarOpen]);
  return (
    <WorkbenchUpdatesProvider
      client={context.client}
      {...(host.native && { native: host.native.updater })}
    >
      <SplitInspectorProvider open={context.inspectorOpen} setOpen={context.setInspectorOpen}>
        {/* 普通聊天和分屏共用外层工作台的设置状态，由下方的设置弹窗读取。 */}
        <AcpComposerSettingsContext value={openAcpSettings}>
          <WorkbenchShellLayout
            host={host}
            board={board}
            context={needsAgentSetup ? { ...context, inspectorOpen: false } : context}
            {...(needsAgentSetup
              ? {
                  workspaceContent: (
                    <WorkbenchAgentSetup
                      language={i18n.resolvedLanguage ?? "zh-CN"}
                      sidebarLabel={context.t("shell.expandSidebar")}
                      onOpenSidebar={context.sidebarOpen ? undefined : toggleSidebar}
                    />
                  ),
                }
              : workspaceOnly
                ? {
                    workspaceContent: (
                      <SplitWorkspaceGrid
                        sidebarOpen={context.sidebarOpen}
                        label={context.t("split.label")}
                        splitLabels={{
                          up: context.t("split.up"),
                          down: context.t("split.down"),
                          left: context.t("split.left"),
                          right: context.t("split.right"),
                          limit: context.t("split.limit"),
                          resizeWidth: context.t("split.resizeWidth"),
                          resizeHeight: context.t("split.resizeHeight"),
                        }}
                        toggleSidebar={toggleSidebar}
                      >
                        {(pane) => (
                          <ScopedTaskPane
                            openSettings={() => {
                              setGlobalSettingsSection("servers");
                            }}
                            host={host}
                            {...pane}
                            {...(todoId === undefined || pane.draftId !== ROUTE_SPLIT_DRAFT_ID
                              ? {}
                              : { todoId })}
                          />
                        )}
                      </SplitWorkspaceGrid>
                    ),
                  }
                : {})}
            scheduled={scheduled}
            {...taskScope}
            temporary={temporary}
            {...(todoId === undefined ? {} : { todoId })}
          />
        </AcpComposerSettingsContext>
        <host.Pet settings={context.globalSettings?.pet} />
        <WorkbenchSettingsPage
          host={host}
          context={context}
          projectToolsEnabled={!remote && !temporary}
        />
      </SplitInspectorProvider>
    </WorkbenchUpdatesProvider>
  );
}

// 外层只管理侧栏和全局设置；各窗口独立订阅任务，避免重复读取同一份聊天历史。
export function WorkbenchShell({ host, ...props }: WorkbenchShellProps & { host: WorkbenchHost }) {
  const current =
    props.taskId === undefined
      ? props.board || props.scheduled
        ? undefined
        : { projectId: props.projectId, draftId: ROUTE_SPLIT_DRAFT_ID }
      : { projectId: props.projectId, taskId: props.taskId };
  const routeKey = JSON.stringify(props);
  return (
    <SplitWorkspaceProvider current={current} routeKey={routeKey}>
      <SplitTaskInteractionProvider>
        <WorkbenchShellContent {...props} host={host} />
      </SplitTaskInteractionProvider>
    </SplitWorkspaceProvider>
  );
}

type PaneProps = SplitPaneIdentity & { host: WorkbenchHost; todoId?: string };

function ScopedTaskPane({ openSettings, ...props }: PaneProps & { openSettings: () => void }) {
  const connections = useServerConnections();
  const pane = useContext(SplitPaneContext);
  const { t } = useTranslation("settings");
  const { connectionId, projectId } = parseProjectRouteId(props.projectId);
  if (!connectionId) return <WorkbenchTaskPane {...props} />;
  const server = connections?.servers.find((item) => item.id === connectionId);
  const status =
    server?.session?.status ??
    ((!connections?.revision && connections?.available && !connections.error) || server
      ? "connecting"
      : "unavailable");
  const fallback = (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-content p-4">
      <p role="status" className="text-body-small">
        {server?.name} {t(`serverStatus.${status}`)}
      </p>
      {connections?.available && status !== "connecting" && (
        <Button type="button" variant="outline" onClick={openSettings}>
          {t("sections.servers")}
        </Button>
      )}
      {pane && !pane.sidebarOpen && (
        <Button type="button" variant="ghost" onClick={pane.toggleSidebar}>
          {t("shell.expandSidebar", { ns: "workbench" })}
        </Button>
      )}
    </div>
  );
  if (!server) return fallback;
  return (
    <ServerScope server={server} fallback={fallback}>
      <WorkbenchTaskPane {...props} projectId={projectId} />
    </ServerScope>
  );
}

const WorkbenchTaskPane = memo(function WorkbenchTaskPane({
  host,
  projectId,
  taskId,
  draftId,
  todoId,
}: PaneProps) {
  const pane = useContext(SplitPaneContext);
  if (pane === null) throw new Error("Missing split pane provider");
  const temporary = projectId === TEMPORARY_TASK_SCOPE_ID;
  const scope = { projectId, ...(taskId === undefined ? {} : { taskId }), temporary };
  const shell = useWorkbenchShellRuntime({
    ...scope,
    paneOnly: true,
    paneActive: pane.active,
  });
  const context = useWorkbenchShellController(shell, scope);
  return (
    <WorkbenchShellLayout
      host={host}
      context={context}
      {...scope}
      {...(draftId === undefined || draftId === ROUTE_SPLIT_DRAFT_ID
        ? {}
        : { composerDraftId: draftId })}
      {...(todoId === undefined ? {} : { todoId })}
      board={false}
      scheduled={false}
      embedded
    />
  );
});
