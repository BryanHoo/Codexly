import { acpQuestionDismissals } from "./mcp-elicitation-request.js";
import { focusSubagentRequest } from "@codexly/ui/agent/subagent-group";
import { lazy, Suspense } from "react";
import { TaskRenameDialog } from "./task-rename-dialog.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

// 子代理完整执行记录只在查看详情时加载，普通对话和重命名不需要这部分时间线。
const SubagentOutputDialog = lazy(() =>
  import("./subagent-output-dialog.js").then((module) => ({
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
  const {
    closeTaskRenameDialog,
    projectRuntime,
    renameActiveTask,
    renameMutation,
    selectedSubagent,
    setSubagentDialogSelection,
    taskRenameOpen,
    title,
  } = context;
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
      {taskRenameOpen && taskId !== undefined ? (
        <TaskRenameDialog
          initialTitle={title}
          isPending={renameMutation.isPending}
          key={`${projectId}:${taskId}`}
          onClose={closeTaskRenameDialog}
          onRename={(nextTitle) => void renameActiveTask(nextTitle)}
        />
      ) : null}
    </>
  );
}
