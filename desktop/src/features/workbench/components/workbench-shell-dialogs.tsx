import { acpQuestionDismissals } from "./mcp-elicitation-request.js";
import { focusSubagentRequest } from "@codexly/ui/agent/subagent-group";
import { SubagentOutputDialog } from "./subagent-output-dialog.js";
import { TaskRenameDialog } from "./task-rename-dialog.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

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
