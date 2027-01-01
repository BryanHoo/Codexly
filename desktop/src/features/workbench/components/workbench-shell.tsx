import {WorkbenchUpdatesProvider} from "@codexly/workbench/views/workbench-updates";
import {nativeUpdater} from "../../../platform/tauri/native-updater.js";
import {
  ROUTE_SPLIT_DRAFT_ID,
  type SplitPaneIdentity,
} from "@codexly/frontend-core/split-workspace";
import { SplitInspectorProvider } from "@codexly/ui/core/split-inspector";
import { WorkbenchAgentSetup, useWorkbenchNeedsAgentSetup } from "@codexly/ui/core/workbench-agent-setup";
import { getCurrentLanguage } from "../../../i18n/i18n.js";
import { AcpComposerSettingsContext, useOpenAcpSetupSettings } from "@codexly/ui/core/acp-composer-settings";
import {
  SplitTaskInteractionProvider,
} from "@codexly/workbench/views/task-interaction";
import {
  SplitWorkspaceProvider,
  SplitWorkspaceGrid,
  useSplitWorkspaceState,
  SplitPaneContext,
} from "@codexly/ui/core/split-workspace";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { useCallback, useContext, memo } from "react";

import { WorkbenchPetLayer } from "../../pets/components/workbench-pet-layer.js";
import { WorkbenchSettingsPage } from "./workbench-settings-page.js";
import { useWorkbenchShellController } from "@codexly/workbench/views/workbench-shell-controller";
import { WorkbenchShellLayout } from "./workbench-shell-layout.js";
import type { WorkbenchShellProps } from "@codexly/workbench/workbench-shell-contracts";
import { useWorkbenchShellRuntime } from "@codexly/workbench/views/workbench-shell-runtime";

function WorkbenchShellContent({
  board = false,
  todoId,
  projectId,
  scheduled = false,
  taskId,
  temporary = false,
}: WorkbenchShellProps) {
  const taskScope = taskId === undefined ? { projectId } : { projectId, taskId };
  const workspace = useSplitWorkspaceState();
  if (workspace === null) throw new Error("Missing split workspace provider");
  const workspaceOnly = workspace.panes.length > 0;
  const shell = useWorkbenchShellRuntime({ ...taskScope, temporary, workspaceOnly });
  const context = useWorkbenchShellController(shell, { ...taskScope, temporary });
  const needsAgentSetup = useWorkbenchNeedsAgentSetup(
    context.capabilities?.runtime === "acp" && !board && !scheduled,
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
    <WorkbenchUpdatesProvider client={context.client} native={nativeUpdater}>
    <SplitInspectorProvider open={context.inspectorOpen} setOpen={context.setInspectorOpen}>
      {/* 普通聊天和分屏共用外层工作台的设置状态，由下方的设置弹窗读取。 */}
      <AcpComposerSettingsContext value={openAcpSettings}>
        <WorkbenchShellLayout
          board={board}
          scheduled={scheduled}
          context={needsAgentSetup ? { ...context, inspectorOpen: false } : context}
          {...(needsAgentSetup
            ? {
                workspaceContent: (
                  <WorkbenchAgentSetup
                    language={getCurrentLanguage()}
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
                      <WorkbenchTaskPane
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
          {...(todoId === undefined ? {} : { todoId })}
          {...taskScope}
          temporary={temporary}
        />
      </AcpComposerSettingsContext>
      <WorkbenchSettingsPage context={context} projectToolsEnabled={!temporary} />
      <WorkbenchPetLayer settings={context.globalSettings?.pet} />
    </SplitInspectorProvider>
    </WorkbenchUpdatesProvider>
  );
}

// 外层只管理侧栏和全局设置；各窗口独立订阅任务，避免重复读取同一份聊天历史。
export function WorkbenchShell(props: WorkbenchShellProps) {
  const current =
    props.taskId === undefined
      ? props.board || props.scheduled
        ? undefined
        : { projectId: props.projectId, draftId: ROUTE_SPLIT_DRAFT_ID }
      : { projectId: props.projectId, taskId: props.taskId };
  const routeKey = JSON.stringify(props);
  return (
    <SplitWorkspaceProvider current={current} routeKey={routeKey} desktop>
      <SplitTaskInteractionProvider>
        <WorkbenchShellContent {...props} />
      </SplitTaskInteractionProvider>
    </SplitWorkspaceProvider>
  );
}

const WorkbenchTaskPane = memo(function WorkbenchTaskPane({
  projectId,
  taskId,
  draftId,
  todoId,
}: SplitPaneIdentity & { todoId?: string }) {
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
      context={context}
      {...(draftId === undefined || draftId === ROUTE_SPLIT_DRAFT_ID
        ? {}
        : { composerDraftId: draftId })}
      {...(todoId === undefined ? {} : { todoId })}
      {...scope}
      board={false}
      scheduled={false}
      embedded
    />
  );
});
