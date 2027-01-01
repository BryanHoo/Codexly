import {
  ProjectGitStatusCoordinator as SharedCoordinator,
  type ProjectGitStatusCoordinatorOptions,
} from "@codexly/frontend-core/project-git-status-coordinator";
import type { ProjectGitStatus } from "@codexly/protocol";
import type { QueryClient } from "@tanstack/react-query";

import type { CodexlyClient } from "@codexly/client";
import { useCallback, useEffect, useMemo } from "react";
import { recordInternalWarning } from "@codexly/frontend-core/internal-diagnostics";
import { isGitUnavailableError, projectGitStatusQueryOptions } from "./project-git-queries.js";
import { notifyActionError, notifyActionSuccess } from "./action-notifications.js";

export * from "@codexly/frontend-core/project-git-status-coordinator";

export class ProjectGitStatusCoordinator extends SharedCoordinator {
  constructor(
    queryClient: QueryClient,
    client: Pick<CodexlyClient, "getProjectGitStatus">,
    options?: ProjectGitStatusCoordinatorOptions,
    warn = recordInternalWarning,
  ) {
    super(
      {
        cached: (projectId, rootPath) =>
          queryClient.getQueryState<ProjectGitStatus>([
            "projects",
            projectId,
            rootPath,
            "git-status",
          ]),
        read: (projectId, rootPath) =>
          queryClient.fetchQuery({
            ...projectGitStatusQueryOptions(projectId, rootPath, client),
            retry: false,
            staleTime: 0,
          }),
        isUnavailable: isGitUnavailableError,
        warn: (error, projectId, rootPath) => {
          warn("git_status_poll_failed", error, { projectId, rootPath });
        },
      },
      options,
    );
  }
}

export function useProjectGitActions(
  queryClient: QueryClient,
  client: Pick<CodexlyClient, "getProjectGitStatus">,
  warn = recordInternalWarning,
) {
  const gitStatusCoordinator = useMemo(
    () => new ProjectGitStatusCoordinator(queryClient, client, undefined, warn),
    [client, queryClient, warn],
  );
  // 每个应用实例只监听一次焦点，分屏仅登记各自正在使用的工作树。
  useEffect(() => gitStatusCoordinator.subscribeWindowFocus(), [gitStatusCoordinator]);
  const refreshProjectGitStatus = useCallback(
    async (projectId: string, rootPath: string) => {
      try {
        await gitStatusCoordinator.refreshProject(projectId, rootPath);
        notifyActionSuccess({ result: "gitRefreshed" });
      } catch (error) {
        warn("git_status_refresh_failed", error, { projectId });
        notifyActionError(error);
      }
    },
    [gitStatusCoordinator, warn],
  );
  return { gitStatusCoordinator, refreshProjectGitStatus };
}
