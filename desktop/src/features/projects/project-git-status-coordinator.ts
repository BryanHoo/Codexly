import {
  ProjectGitStatusCoordinator as SharedCoordinator,
  type ProjectGitStatusCoordinatorOptions,
} from "@codexly/frontend-core/project-git-status-coordinator";
import type { ProjectGitStatus } from "@codexly/protocol";
import type { QueryClient } from "@tanstack/react-query";

import { recordInternalWarning } from "../notifications/internal-diagnostics.js";
import { installProjectGitStatusFocusRefresh } from "./project-git-focus-refresh.js";
import { isGitUnavailableError } from "@codexly/workbench/project-git-queries";
import { type NativeGitStatusClient, projectGitStatusQueryOptions } from "./project-queries.js";

export * from "@codexly/frontend-core/project-git-status-coordinator";

export class ProjectGitStatusCoordinator extends SharedCoordinator {
  readonly #disposeFocusRefresh: () => void;

  constructor(queryClient: QueryClient, client: NativeGitStatusClient, options?: ProjectGitStatusCoordinatorOptions) {
    super({
      cached: (projectId, rootPath) =>
        queryClient.getQueryState<ProjectGitStatus>(["projects", projectId, rootPath, "git-status"]),
      read: (projectId, rootPath) => queryClient.fetchQuery({
        ...projectGitStatusQueryOptions(projectId, rootPath, client),
        retry: false,
        staleTime: 0,
      }),
      isUnavailable: isGitUnavailableError,
      warn: (error, projectId, rootPath) =>
        recordInternalWarning("git_status_poll_failed", error, { projectId, rootPath }),
    }, options);
    this.#disposeFocusRefresh = installProjectGitStatusFocusRefresh(queryClient);
  }

  override dispose(): void {
    this.#disposeFocusRefresh();
    super.dispose();
  }
}
