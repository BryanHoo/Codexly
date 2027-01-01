import { useEffect, useRef } from "react";
import { isRootGitProject } from "@codexly/frontend-core/project-git-availability";
import { useQuery } from "@tanstack/react-query";
import type { CodexlyClient } from "@codexly/client";
import type { recordInternalWarning } from "@codexly/frontend-core/internal-diagnostics";
import { notifyActionError } from "./action-notifications.js";
import type { ProjectGitStatusCoordinator } from "./project-git-status-coordinator.js";
import {
  isGitUnavailableError,
  projectGitStatusQueryOptions,
  projectGitDetailedStatusQueryOptions,
} from "./project-git-queries.js";
import {
  deriveWorkbenchInspectorActivation,
  shouldEnableProjectGitDetails,
  type WorkbenchInspectorTab,
} from "./workbench-inspector-activation.js";

type UseProjectGitStatusRefreshOptions = Readonly<{
  enabled: boolean;
  coordinator: Pick<ProjectGitStatusCoordinator, "observeProject" | "refreshObservedProject">;
  projectId: string;
  rootPath: string;
  scopeKey: string;
  worktree: boolean;
}>;

export function refreshProjectGitStatusForScopeChange(
  previousScopeKey: string,
  scopeKey: string,
  enabled: boolean,
  refresh: () => unknown,
): string {
  if (enabled && previousScopeKey !== scopeKey) void refresh();
  return scopeKey;
}

export function useProjectGitStatusRefresh({
  enabled,
  coordinator,
  projectId,
  rootPath,
  scopeKey,
  worktree,
}: UseProjectGitStatusRefreshOptions): void {
  const previousScopeKeyRef = useRef(scopeKey);

  useEffect(() => {
    if (!enabled) return;
    // 根目录登记不依赖 Task 身份，切换任务时不会重建共享焦点监听或轮询计时器。
    return coordinator.observeProject(projectId, rootPath, worktree);
  }, [enabled, coordinator, projectId, rootPath, worktree]);

  useEffect(() => {
    // 同一工作台内切换 Task 不会重新挂载 Query，需要主动校准 Git 状态。
    previousScopeKeyRef.current = refreshProjectGitStatusForScopeChange(
      previousScopeKeyRef.current,
      scopeKey,
      enabled,
      () => {
        coordinator.refreshObservedProject(projectId, rootPath);
      },
    );
  }, [enabled, projectId, rootPath, scopeKey, coordinator]);
}

export function useProjectGitStatus({
  client,
  projectId,
  taskId,
  temporary,
  selectedRootPath,
  worktree,
  coordinator,
  inspectorOpen,
  inspectorTab,
  warn,
}: Readonly<{
  client: Pick<CodexlyClient, "getProjectGitStatus">;
  projectId: string;
  taskId: string | undefined;
  temporary: boolean;
  selectedRootPath: string | undefined;
  worktree: boolean;
  coordinator: ProjectGitStatusCoordinator;
  inspectorOpen: boolean;
  inspectorTab: WorkbenchInspectorTab;
  warn: typeof recordInternalWarning;
}>) {
  const enabled = !temporary && selectedRootPath !== undefined;
  const rootPath = selectedRootPath ?? "";
  const gitStatusQuery = useQuery(
    projectGitStatusQueryOptions(projectId, rootPath, client, enabled),
  );
  useProjectGitStatusRefresh({
    enabled: enabled && isRootGitProject(gitStatusQuery.data),
    coordinator,
    projectId,
    rootPath,
    worktree,
    scopeKey: JSON.stringify([projectId, taskId, rootPath]),
  });
  useEffect(() => {
    if (gitStatusQuery.error === null) return;
    warn("git_status_query_failed", gitStatusQuery.error, { projectId });
    if (isGitUnavailableError(gitStatusQuery.error)) notifyActionError(gitStatusQuery.error);
  }, [gitStatusQuery.error, projectId, warn]);
  const active = deriveWorkbenchInspectorActivation({
    contextOnly: temporary,
    gitStatus: gitStatusQuery.data,
    inspectorOpen,
    requestedTab: inspectorTab,
    taskId,
  });
  const gitStatusDetailsQuery = useQuery(
    projectGitDetailedStatusQueryOptions(
      projectId,
      rootPath,
      null,
      gitStatusQuery.data?.snapshot ?? "",
      enabled &&
        shouldEnableProjectGitDetails({
          activePanel: active.project || active.changes,
          gitStatus: gitStatusQuery.data,
          temporary,
        }),
      client,
    ),
  );
  return { gitStatusQuery, gitStatusDetailsQuery };
}
