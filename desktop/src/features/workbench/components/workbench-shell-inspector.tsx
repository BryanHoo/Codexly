import { WorkbenchInspectorMotion } from "@codexly/ui/core/workbench-inspector-motion";
import { WorkbenchInspectorRail } from "@codexly/ui/core/workbench-inspector-toggle";
import { i18n } from "../../../i18n/i18n.js";
import { useContext, type RefObject } from "react";
import { createPortal } from "react-dom";
import { SplitPaneContext } from "@codexly/ui/core/split-workspace";
import { useSplitInspector } from "@codexly/ui/core/split-inspector";
import { WorkbenchInspector } from "./workbench-inspector.js";
import type { WorkbenchComposerHandle } from "./workbench-composer.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";
import { getAvailableWorkbenchInspectorTabs, getWorkbenchInspectorMountKey } from "../workbench-inspector-activation.js";

export function WorkbenchShellInspector({ context, composerRef, projectId, taskId, temporary }: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  composerRef: RefObject<WorkbenchComposerHandle | null>;
  projectId: string;
  taskId?: string;
  temporary: boolean;
}>) {
  const pane = useContext(SplitPaneContext);
  const inspector = useSplitInspector();
  const {
    client,
    closeInspector,
    expandedFileTreePaths,
    gitStatusQuery,
    inspectorOpen,
    inspectorTab,
    inspectorTask,
    loadProjectFileDiff,
    openFileDiff,
    openProjectFileDiff,
    openFileReview,
    openProjectFile,
    projectName,
    projectOpenCapabilitiesQuery,
    projectPath,
    projectPathOpenLockRef,
    projectPathOpenMutation,
    taskAttachmentOpenMutation,
    refreshProjectGitStatus,
    runtime,
    selectedRootPath,
    selectedRootId,
    openInspectorDocument,
    setFileTreeExpansion,
    setInspectorOpen,
    setInspectorTab,
    setSubagentDialogSelection,
    skillsQuery,
    subagents,
  } = context;
  // 只挂载活动窗口的右栏；沿用该窗口的运行时，避免另读一次任务历史。
  if (pane !== null && (!pane.active || inspector?.target == null)) return null;
  const rail = inspectorOpen ? null : (
      <WorkbenchInspectorRail
        label={i18n.t("inspector.title", { ns: "conversation" })}
        expandLabel={context.t("shell.expandInspector")}
        tabs={getAvailableWorkbenchInspectorTabs(taskId, gitStatusQuery.data, { contextOnly: temporary })}
        getTabLabel={(tab) => i18n.t(`inspector.${tab}`, { ns: "conversation" })}
        onSelectTab={setInspectorTab}
        onOpen={() => {
          setInspectorOpen(true);
        }}
        shellRef={context.workbenchShellRef}
      />
    );
  const cancelBackground = inspectorOpen && taskId
    ? client.cancelAcpBackground?.bind(client, projectId, taskId)
    : undefined;
  const controlGoal = inspectorOpen && taskId && runtime?.metadata?.runtime === "acp"
    ? client.controlAcpGoal?.bind(client, projectId, taskId)
    : undefined;
  const panel = inspectorOpen ? (
          <WorkbenchInspector
            {...(cancelBackground ? { onCancelAcpBackground: cancelBackground } : {})}
            contextOnly={temporary}
            expandedFileTreePaths={expandedFileTreePaths}
            gitStatusError={gitStatusQuery.error}
            gitStatusPending={gitStatusQuery.isPending}
            gitStatusRefreshing={gitStatusQuery.isFetching}
            gitClient={client}
            onClose={closeInspector}
                        loadProjectFileDiff={loadProjectFileDiff}
            onOpenLoadedDiff={openFileDiff}
            onOpenCommit={(commit, repository) => {
              openInspectorDocument({
                id: `commit:${repository ?? "root"}:${commit.sha}`,
                kind: "commit",
                commit,
                ...(repository === undefined ? {} : { repository }),
              });
            }}
            onFileTreeExpandedChange={(nextExpandedPaths) => {
              setFileTreeExpansion({
                paths: new Set(nextExpandedPaths),
                scope: `${projectId}:${selectedRootPath ?? "temporary"}`,
              });
            }}
            onClearGoal={() =>
              taskId === undefined
                ? Promise.resolve()
                : (controlGoal ? controlGoal("clear") : client.clearTaskGoal(projectId, taskId)).then(() => undefined)
            }
            onGoalStatusChange={(status) =>
              taskId === undefined
                ? Promise.resolve()
                : (controlGoal ? controlGoal(status === "paused" ? "pause" : "resume")
                    : client.updateTaskGoal(projectId, taskId, { status })).then(() => undefined)
            }

            onOpenFileDiff={openProjectFileDiff}
            onOpenProjectPath={(appId, path) => {
              projectPathOpenMutation.reset();
              void projectPathOpenLockRef.current
                .run(() => projectPathOpenMutation.mutateAsync({ appId, path }))
                .catch(() => undefined);
            }}
            onOpenProjectFile={openProjectFile}
            onOpenTaskAttachment={(attachmentId) => {
              if (taskId !== undefined) {
                taskAttachmentOpenMutation.mutate({ attachmentId, taskId });
              }
            }}
            onReferenceProjectPath={(entry) => {
              // 文件标签隐藏聊天时先恢复输入框；保存失败时仍留在文件，避免丢失修改。
        void Promise.resolve(context.documentWorkspace.select(null)).then((selected) => {
          if (selected) requestAnimationFrame(() => composerRef.current?.referenceProjectPath(entry));
        });
            }}
            onRefreshGitStatus={() => {
              if (selectedRootPath !== undefined) {
                void refreshProjectGitStatus(projectId, selectedRootPath);
              }
            }}
            onRefreshProject={() =>
              selectedRootPath === undefined
                ? Promise.resolve()
                : refreshProjectGitStatus(projectId, selectedRootPath)
            }
            onReviewFileChanges={openFileReview}
            onCommitChanges={() => setInspectorTab("changes")}
            onTabChange={setInspectorTab}
            onOpenSubagent={(selection) => {
              if (taskId !== undefined) {
                setSubagentDialogSelection({ parentTaskId: taskId, projectId, selection });
              }
            }}
            projectName={projectName}
            projectId={projectId}
            projectOpenApps={projectOpenCapabilitiesQuery.data?.apps ?? []}
            projectOpenPending={projectPathOpenMutation.isPending}
            projectPath={projectPath}
            projectRootId={selectedRootId ?? ""}
            {...(selectedRootPath === undefined ? {} : { sourceRootPath: selectedRootPath })}
            skills={skillsQuery.data?.data ?? []}
            subagents={subagents}
            tab={inspectorTab}
            {...(inspectorTask === undefined ? {} : { task: inspectorTask })}
            {...(taskId === undefined ? {} : { taskId })}
            {...(runtime.store === undefined ? {} : { taskStore: runtime.store })}
            {...(gitStatusQuery.data === undefined ? {} : { gitStatus: gitStatusQuery.data })}
          />
  ) : null;
  const content = (
    <>
      <WorkbenchInspectorMotion
        key={getWorkbenchInspectorMountKey({ projectId, taskId })}
        open={inspectorOpen}
        shellRef={context.workbenchShellRef}
      >
        {panel}
      </WorkbenchInspectorMotion>
      {rail}
    </>
  );
  return pane !== null && inspector?.target != null ? createPortal(content, inspector.target) : content;
}
