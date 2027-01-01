import { acpQuestionDismissals } from "@codexly/workbench/views/pending-request";
import { focusSubagentRequest } from "@codexly/ui/agent/subagent-group";
import { lazy, Suspense } from "react";
import { TaskRenameDialog } from "@codexly/workbench/views/task-rename-dialog";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

// 子代理完整执行记录只在查看详情时加载，普通对话和重命名不需要这部分时间线。
const SubagentOutputDialog = lazy(() =>
  import("@codexly/workbench/views/subagent-output-dialog").then((module) => ({
    default: module.SubagentOutputDialog,
  })),
);

export function WorkbenchShellDialogs({
  context,
  projectId,
  taskId,
}: Readonly<{
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  taskId?: string;
}>) {
  const { projectRuntime, selectedSubagent, setSubagentDialogSelection, taskRenameDialog } =
    context;
  const hasDismissed = acpQuestionDismissals.useHasDismissed();
  const request = selectedSubagent?.requestId
    ? context.runtime.store?.getState().pendingRequestsById[selectedSubagent.requestId]
    : undefined;
  return (
    <>
      {selectedSubagent ? (
        <Suspense fallback={null}>
          <SubagentOutputDialog
            onLocateRequest={
              request?.status === "pending" && !hasDismissed(request)
                ? (id) => {
                    focusSubagentRequest(
                      context.workbenchShellRef.current,
                      id,
                      context.setInspectorOpen,
                    );
                  }
                : undefined
            }
            onClose={() => {
              setSubagentDialogSelection(null);
            }}
            projectId={projectId}
            projectRuntime={projectRuntime}
            selection={selectedSubagent}
          />
        </Suspense>
      ) : null}
      {taskRenameDialog && (
        <TaskRenameDialog key={JSON.stringify([projectId, taskId])} {...taskRenameDialog} />
      )}
    </>
  );
}
