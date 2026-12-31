type ProjectRoot = Readonly<{ id: string; path: string }>;

export function resolveWorkbenchTaskRoot(
  input: Readonly<{
    projectRoots: readonly ProjectRoot[];
    selectedRoot: ProjectRoot | undefined;
    taskId: string | undefined;
    taskKnown: boolean;
    metadataTaskId: string | undefined;
    reportedWorkspacePath: string | undefined;
    temporary: boolean;
  }>,
) {
  const workspacePath = input.projectRoots.some((root) => root.path === input.reportedWorkspacePath)
    ? undefined
    : input.reportedWorkspacePath;
  const pending =
    input.taskId !== undefined && !input.taskKnown && input.metadataTaskId !== input.taskId;
  if (input.temporary || pending) {
    return {
      activeRootId: undefined,
      projectRoots: input.projectRoots,
      selectedRootPath: undefined,
    };
  }
  if (workspacePath !== undefined) {
    // worktree 任务只有一个固定工作区，避免根选择器切回原仓库。
    // 任务切换后工作树和原生终端使用同一身份，避免将宿主长路径用作标识。
    const id = `worktree:${input.taskId ?? "draft"}`;
    return {
      activeRootId: id,
      projectRoots: [{ id, path: workspacePath }],
      selectedRootPath: workspacePath,
    };
  }
  return {
    activeRootId: input.selectedRoot?.id,
    projectRoots: input.projectRoots,
    selectedRootPath: input.selectedRoot?.path,
  };
}
