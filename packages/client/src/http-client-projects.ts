import {
  AddProjectResponseSchema,
  AgentMcpServerPageSchema,
  AgentMutationErrorSchema,
  AgentProjectDefaultsResponseSchema,
  AgentSkillPageSchema,
  CommitProjectChangesResponseSchema,
  CreateProjectWorktreeResponseSchema,
  DeleteProjectFileResponseSchema,
  type CreateProjectBranchRequest,
  type CreateProjectWorktreeRequest,
  GenerateCommitMessageResponseSchema,
  HostFileListingSchema,
  OpenProjectResponseSchema,
  ProjectDirectoryListingSchema,
  ProjectFileTreeSchema,
  ProjectFileSearchPageSchema,
  ProjectGitHistoryPageSchema,
  ProjectGitCommitFileDiffSchema,
  ProjectGitCommitFilesPageSchema,
  ProjectGitStatusSchema,
  ProjectGitWorktreePageSchema,
  ProjectWorktreeMutationResponseSchema,
  ProjectOpenCapabilitiesResponseSchema,
  ProjectPageSchema,
  StopProjectFileSearchResponseSchema,
  RemoveProjectResponseSchema,
  ReloadAgentMcpServersResponseSchema,
  RenameProjectResponseSchema,
  RenameProjectFileResponseSchema,
  ReorderProjectsResponseSchema,
  type AddProjectResponse,
  type AgentMcpServerPage,
  type AgentProjectDefaults,
  type AgentProjectDefaultsResponse,
  type AgentSkillPage,
  type CommitProjectChangesRequest,
  type CommitProjectChangesResponse,
  type DeleteProjectFileRequest,
  type DeleteProjectFileResponse,
  type GenerateCommitMessageRequest,
  type GenerateCommitMessageResponse,
  type HostFileKind,
  type HostFileListing,
  type OpenProjectRequest,
  type OpenProjectResponse,
  type ProjectDirectoryListing,
  type ProjectFileTree,
  type ProjectFileSearchPage,
  type ProjectGitHistoryPage,
  type ProjectGitHistoryQuery,
  type ProjectGitCommitFileDiff,
  type ProjectGitCommitFileDiffQuery,
  type ProjectGitCommitFilesPage,
  type ProjectGitCommitFilesQuery,
  type ProjectGitStatus,
  type ProjectGitStatusQuery,
  type ProjectGitWorktreePage,
  type ProjectOpenCapabilitiesResponse,
  type Project,
  type ProjectPage,
  type StopProjectFileSearchResponse,
  type SwitchProjectBranchRequest,
  type SwitchProjectWorktreeRequest,
  type ProjectWorktreeMutationResponse,
  type RemoveProjectResponse,
  type RenameProjectResponse,
  type RenameProjectFileRequest,
  type RenameProjectFileResponse,
  type ReloadAgentMcpServersResponse,
  type ReloadAgentMcpServersRequest,
  type ReorderProjectsResponse,
} from "@codexly/protocol";

import {
  appendQuery,
  projectPath,
  taskPath,
  type MutationOptions,
  type ReadOptions,
} from "./http-client-transport.js";
import { FileCreationHttpClient } from "./http-client-file-creation.js";

type ProjectMutationOptions = MutationOptions & { expectedProject?: Project };
function expectedProject(project?: Project) {
  return { expectedRootId: project?.roots[0]?.id, expectedName: project?.name };
}

export type ListFilesystemEntriesOptions = ReadOptions &
  Readonly<{
    includeHidden?: boolean;
  }>;

export class ProjectHttpClient extends FileCreationHttpClient {
  public async listSkills(projectId: string, options: ReadOptions = {}): Promise<AgentSkillPage> {
    return this.read(`${projectPath(projectId)}/skills`, AgentSkillPageSchema, options);
  }

  public async listMcpServers(
    projectId: string,
    taskId: string,
    options: ReadOptions = {},
  ): Promise<AgentMcpServerPage> {
    return this.read(
      `${taskPath(projectId, taskId)}/mcp-servers`,
      AgentMcpServerPageSchema,
      options,
      AgentMutationErrorSchema,
    );
  }
  public async retryMcpServers(
    projectId: string,
    taskId: string,
    options: MutationOptions & ReloadAgentMcpServersRequest = {},
  ): Promise<ReloadAgentMcpServersResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/mcp-servers/retry`,
      options.action ? { action: options.action } : {},
      ReloadAgentMcpServersResponseSchema,
      options,
    );
  }

  public async listProjects(options: ReadOptions = {}): Promise<ProjectPage> {
    return this.read("/v1/projects", ProjectPageSchema, options);
  }

  public async listProjectDirectories(
    path?: string,
    options: ListFilesystemEntriesOptions = {},
  ): Promise<ProjectDirectoryListing> {
    return this.read(
      appendQuery("/v1/project-directories", {
        path,
        includeHidden: options.includeHidden === true ? "true" : undefined,
      }),
      ProjectDirectoryListingSchema,
      options,
    );
  }

  public async listHostFiles(
    kind: HostFileKind,
    path?: string,
    options: ListFilesystemEntriesOptions & { projectId?: string } = {},
  ): Promise<HostFileListing> {
    return this.read(
      appendQuery("/v1/host-files", {
        kind,
        path,
        projectId: options.projectId,
        includeHidden: options.includeHidden === true ? "true" : undefined,
      }),
      HostFileListingSchema,
      options,
    );
  }

  public async reorderProjects(
    projectIds: readonly string[],
    options: MutationOptions = {},
  ): Promise<ReorderProjectsResponse> {
    return this.mutation(
      "/v1/projects/order",
      { projectIds },
      ReorderProjectsResponseSchema,
      options,
      "PUT",
    );
  }

  public async getProjectDefaults(
    projectId: string,
    options: ReadOptions = {},
  ): Promise<AgentProjectDefaultsResponse> {
    return this.read(
      `${projectPath(projectId)}/defaults`,
      AgentProjectDefaultsResponseSchema,
      options,
    );
  }

  public async updateProjectDefaults(
    projectId: string,
    settings: AgentProjectDefaults,
    options: MutationOptions = {},
  ): Promise<AgentProjectDefaultsResponse> {
    return this.mutation(
      `${projectPath(projectId)}/defaults`,
      settings,
      AgentProjectDefaultsResponseSchema,
      options,
      "PUT",
    );
  }

  public async addProject(
    rootPaths: readonly string[],
    options: ProjectMutationOptions & { relinkProjectId?: string } = {},
  ): Promise<AddProjectResponse> {
    return this.mutation(
      options.relinkProjectId ? `${projectPath(options.relinkProjectId)}/relink` : "/v1/projects",
      { roots: rootPaths.map((path) => ({ path })), ...expectedProject(options.expectedProject) },
      AddProjectResponseSchema,
      options,
    );
  }

  public async renameProject(
    projectId: string,
    name: string,
    options: ProjectMutationOptions = {},
  ): Promise<RenameProjectResponse> {
    return this.mutation(
      `${projectPath(projectId)}/rename`,
      { name, ...expectedProject(options.expectedProject) },
      RenameProjectResponseSchema,
      options,
    );
  }

  public async removeProject(
    projectId: string,
    options: ProjectMutationOptions & { permanent?: boolean } = {},
  ): Promise<RemoveProjectResponse> {
    return this.mutation(
      `${projectPath(projectId)}/remove`,
      { permanent: options.permanent ?? false, ...expectedProject(options.expectedProject) },
      RemoveProjectResponseSchema,
      options,
    );
  }

  public async getProjectOpenCapabilities(
    projectId: string,
    options: ReadOptions = {},
  ): Promise<ProjectOpenCapabilitiesResponse> {
    return this.read(
      `${projectPath(projectId)}/open-capabilities`,
      ProjectOpenCapabilitiesResponseSchema,
      options,
    );
  }

  public async openProject(
    projectId: string,
    rootPath: string | undefined,
    request: OpenProjectRequest,
    options: MutationOptions = {},
  ): Promise<OpenProjectResponse> {
    const { taskId, ...action } = request;
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/open`, { rootPath, taskId }),
      action,
      OpenProjectResponseSchema,
      options,
    );
  }

  public async getProjectGitStatus(
    projectId: string,
    query: ProjectGitStatusQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitStatus> {
    const { cursor, diffPath, diffStaged, includeDiff, paged, repository, rootPath } = query;
    const params = { cursor, diffPath, diffStaged, includeDiff, paged, repository, rootPath };
    return this.read(
      appendQuery(`/v1/projects/${encodeURIComponent(projectId)}/git/status`, params),
      ProjectGitStatusSchema,
      options,
    );
  }

  public async getProjectGitHistory(
    projectId: string,
    query: ProjectGitHistoryQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitHistoryPage> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/git/history`, {
        cursor: query.cursor,
        repository: query.repository,
        rootPath: query.rootPath,
      }),
      ProjectGitHistoryPageSchema,
      options,
    );
  }

  public async getProjectGitCommitFiles(
    projectId: string,
    query: ProjectGitCommitFilesQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitCommitFilesPage> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/git/commit-files`, {
        cursor: query.cursor,
        repository: query.repository,
        rootPath: query.rootPath,
        sha: query.sha,
      }),
      ProjectGitCommitFilesPageSchema,
      options,
    );
  }

  public async getProjectGitCommitFileDiff(
    projectId: string,
    query: ProjectGitCommitFileDiffQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitCommitFileDiff> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/git/commit-diff`, {
        cursor: query.cursor,
        path: query.path,
        repository: query.repository,
        rootPath: query.rootPath,
        sha: query.sha,
      }),
      ProjectGitCommitFileDiffSchema,
      options,
    );
  }

  public async switchProjectBranch(
    projectId: string,
    rootPath: string,
    request: SwitchProjectBranchRequest,
    options: MutationOptions = {},
  ): Promise<ProjectGitStatus> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/branch`, { rootPath }),
      request,
      ProjectGitStatusSchema,
      options,
    );
  }

  public async createProjectBranch(
    projectId: string,
    rootPath: string,
    request: CreateProjectBranchRequest,
    options: MutationOptions = {},
  ): Promise<ProjectGitStatus> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/branches`, { rootPath }),
      request,
      ProjectGitStatusSchema,
      options,
    );
  }

  public async listProjectWorktrees(
    projectId: string,
    rootPath: string,
    options: ReadOptions = {},
  ): Promise<ProjectGitWorktreePage> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/git/worktrees`, { rootPath }),
      ProjectGitWorktreePageSchema,
      options,
    );
  }

  public async createProjectWorktree(
    projectId: string,
    rootPath: string,
    request: CreateProjectWorktreeRequest,
    options: MutationOptions = {},
  ) {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/worktrees`, { rootPath }),
      request,
      CreateProjectWorktreeResponseSchema,
      options,
    );
  }

  public async switchProjectWorktree(
    projectId: string,
    rootPath: string,
    request: SwitchProjectWorktreeRequest,
    options: MutationOptions = {},
  ): Promise<ProjectWorktreeMutationResponse> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/worktree`, { rootPath }),
      request,
      ProjectWorktreeMutationResponseSchema,
      options,
    );
  }

  public async generateCommitMessage(
    projectId: string,
    rootPath: string,
    request: GenerateCommitMessageRequest,
    options: MutationOptions = {},
  ): Promise<GenerateCommitMessageResponse> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/commit-message`, { rootPath }),
      request,
      GenerateCommitMessageResponseSchema,
      options,
    );
  }

  public async commitProjectChanges(
    projectId: string,
    rootPath: string,
    request: CommitProjectChangesRequest,
    options: MutationOptions = {},
  ): Promise<CommitProjectChangesResponse> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/git/commits`, { rootPath }),
      request,
      CommitProjectChangesResponseSchema,
      options,
    );
  }

  public async listProjectFiles(
    projectId: string,
    rootPath: string,
    directoryPath: string | null,
    options: ReadOptions = {},
  ): Promise<ProjectFileTree> {
    const requestPath = appendQuery(`/v1/projects/${encodeURIComponent(projectId)}/files/tree`, {
      path: directoryPath ?? undefined,
      rootPath,
    });
    return this.read(requestPath, ProjectFileTreeSchema, options);
  }

  public async renameProjectFile(
    projectId: string,
    rootPath: string,
    request: RenameProjectFileRequest,
    options: MutationOptions = {},
  ): Promise<RenameProjectFileResponse> {
    return this.mutation(
      appendQuery(`/v1/projects/${encodeURIComponent(projectId)}/files/rename`, { rootPath }),
      request,
      RenameProjectFileResponseSchema,
      options,
    );
  }

  public async deleteProjectFile(
    projectId: string,
    rootPath: string,
    request: DeleteProjectFileRequest,
    options: MutationOptions = {},
  ): Promise<DeleteProjectFileResponse> {
    return this.mutation(
      appendQuery(`/v1/projects/${encodeURIComponent(projectId)}/files/delete`, { rootPath }),
      request,
      DeleteProjectFileResponseSchema,
      options,
    );
  }

  public async searchProjectFiles(
    projectId: string,
    rootPath: string,
    query: string,
    sessionId: string,
    options: ReadOptions & { cursor?: string } = {},
  ): Promise<ProjectFileSearchPage> {
    const requestPath = appendQuery(`/v1/projects/${encodeURIComponent(projectId)}/files/search`, {
      query,
      cursor: options.cursor,
      rootPath,
      sessionId,
    });
    return this.read(requestPath, ProjectFileSearchPageSchema, options);
  }

  public async stopProjectFileSearch(
    projectId: string,
    rootPath: string,
    sessionId: string,
    options: MutationOptions = {},
  ): Promise<StopProjectFileSearchResponse> {
    return this.mutation(
      `/v1/projects/${encodeURIComponent(projectId)}/files/search/stop`,
      { rootPath, sessionId },
      StopProjectFileSearchResponseSchema,
      options,
    );
  }
}
