import {
  ProjectGitStatusCoordinator as SharedCoordinator,
  type ProjectGitStatusCoordinatorOptions,
} from "@codexly/frontend-core/project-git-status-coordinator";
import type { ProjectGitStatus } from "@codexly/protocol";
import type { QueryClient } from "@tanstack/react-query";

import { recordInternalWarning } from "../notifications/internal-diagnostics.js";
import { type CodexlyGitStatusClient, projectGitStatusQueryOptions } from "./project-queries.js";

export * from "@codexly/frontend-core/project-git-status-coordinator";

export class ProjectGitStatusCoordinator extends SharedCoordinator {
  constructor(
    queryClient: QueryClient,
    client: CodexlyGitStatusClient,
    options?: ProjectGitStatusCoordinatorOptions,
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
        warn: (error, projectId, rootPath) => {
          recordInternalWarning("git_status_poll_failed", error, { projectId, rootPath });
        },
      },
      options,
    );
  }
}
