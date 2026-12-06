import { ACP_AGENT_INSTALL_FAILED, type AgentEngine } from "@codexly/protocol";
import { AcpAgentInstallError } from "@codexly/core";
import type { CreateProjectFileRequest, CreateProjectFileResponse } from "@codexly/protocol";
import type {
  AsyncQuestionRepository,
  ProjectTodoRepository,
  TaskSubmissionRepository,
  LocalCatalogStore,
} from "@codexly/core";
import type {
  AgentFileSearchProvider,
  AgentProvider,
  AgentProviderConnectionRepository,
  AgentProviderTurnInput,
  AgentRuntimeProvider,
  AgentSettingsRepository,
  AgentTaskScope,
  PendingRequestResolutionError,
  ProjectRepository,
  ScheduledTaskAttachmentRecord,
  WorkbenchPetProvider,
} from "@codexly/core";
import type {
  AppInfoResponse,
  AppInfoQuery,
  AppUpdateProgressResponse,
  AgentAttachmentKind,
  AgentCapabilities,
  AgentGlobalSettings,
  AgentModel,
  AgentModelPage,
  AgentMutationError,
  AgentProjectDefaults,
  AgentPromptInput,
  AgentTask,
  AgentTaskSettings,
  CommitProjectChangesRequest,
  PushProjectCommitsRequest,
  PushProjectCommitsResponse,
  CommitProjectChangesResponse,
  DeleteProjectFileResponse,
  CreateProjectBranchRequest,
  CreateProjectWorktreeRequest,
  GenerateCommitMessageRequest,
  HostFileKind,
  HostFileListing,
  InstallAppUpdateResponse,
  ProjectDirectoryListing,
  ProjectFileTree,
  ProjectGitHistoryPage,
  ProjectGitHistoryQuery,
  ProjectGitCommitFileDiff,
  ProjectGitCommitFileDiffQuery,
  ProjectGitCommitFilesPage,
  ProjectGitCommitFilesQuery,
  ProjectGitStatus,
  ProjectGitStatusQuery,
  ProjectGitWorktree,
  ProjectGitWorktreePage,
  ProjectSourceFile,
  RenameProjectFileResponse,
  SwitchProjectBranchRequest,
  SwitchProjectWorktreeRequest,
} from "@codexly/protocol";

import type { AgentEventStream } from "../agent-event-stream.js";
import type { AccessSessionService } from "../access-control.js";
import type { AttachmentStore } from "../attachment-store.js";
import type { GitCommitError } from "../git-commit.js";
import type { HostAttachmentSource } from "../host-file-browser.js";
import type { ProjectOpenService } from "../project-open.js";
import type { ProjectImageFile } from "../project-image-file.js";
import type { ProjectFileDownload } from "../project-file-download.js";
import type { PersistentTaskQueue } from "../persistent-task-queue.js";
import type { WorkbenchChanges } from "../workbench-changes.js";
import type { WebSocketLifecycle } from "../websocket-lifecycle.js";

export class MutationHttpError extends Error {
  public constructor(
    public readonly code: AgentMutationError["code"],
    message: string,
    public readonly statusCode: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "MutationHttpError";
  }
}

export function throwAcpInstallHttpError(
  error: unknown,
  operation = "ACP 宿主未能完成安装操作",
): never {
  const detail = AcpAgentInstallError.from(error, operation);
  throw new MutationHttpError(ACP_AGENT_INSTALL_FAILED, detail.message, 422);
}

export function toMcpProviderHttpError(error: unknown): MutationHttpError {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : "MCP provider request failed";
  return new MutationHttpError("PROVIDER_ERROR", message, 502, true);
}

export type ProjectRuntimeContext = Readonly<{
  eventStream: AgentEventStream;
  provider: AgentProvider;
  scope: AgentTaskScope;
  transportMetrics: {
    activeClients: number;
    slowClientDisconnects: number;
  };
  unsubscribe: () => void;
}>;

export type ProjectContextResolver = (
  projectId: string,
) => Promise<ProjectRuntimeContext | undefined>;

export type RunIdempotent = <T>(
  scope: readonly string[],
  key: string,
  payload: unknown,
  action: () => Promise<T> | T,
) => Promise<T>;

export type TaskStartRecovery = Readonly<{
  fingerprint: string;
  settings?: AgentTaskSettings;
  task: AgentTask;
}>;

export interface ServerRouteContext {
  readonly localCatalogStore?: LocalCatalogStore | undefined;
  readonly websocketLifecycle: WebSocketLifecycle;
  readonly workbenchChanges: WorkbenchChanges;
  readonly projectTodoRepository?: ProjectTodoRepository;
  readonly submissionRepository: TaskSubmissionRepository;
  readonly asyncQuestionRepository?: AsyncQuestionRepository;
  readonly accessService?: AccessSessionService;
  readonly activeGitMutations: Set<string>;
  readonly assertCommitSelection: (
    status: ProjectGitStatus,
    request: GenerateCommitMessageRequest,
  ) => void;
  readonly assertValidProjectDefaults: (
    models: readonly AgentModel[],
    settings: Pick<AgentTaskSettings, "model" | "reasoningEffort" | "sandboxMode">,
  ) => void;
  readonly attachmentStore: AttachmentStore;
  readonly buildCommitMessagePrompt: (
    status: ProjectGitStatus,
    request: GenerateCommitMessageRequest,
    customPrompt: string,
  ) => string;
  readonly capabilities: AgentCapabilities;
  readonly pushProjectCommits: (
    projectRoot: string,
    request: PushProjectCommitsRequest,
  ) => Promise<PushProjectCommitsResponse>;
  readonly commitProjectChanges: (
    projectRoot: string,
    request: CommitProjectChangesRequest,
  ) => Promise<Omit<CommitProjectChangesResponse, "history" | "status">>;
  readonly generateCommitMessageWithCodex: (
    provider: AgentProvider,
    prompt: string,
    settings: AgentTaskSettings,
  ) => Promise<string>;
  readonly getProjectContext: ProjectContextResolver;
  readonly fingerprintPayload: (payload: unknown) => string;
  readonly idempotencyCacheSize: number;
  readonly installAppUpdate: (version: string) => Promise<InstallAppUpdateResponse>;
  readonly listModels: (engine?: AgentEngine) => Promise<readonly AgentModel[]>;
  readonly maximumAttachmentBytes: (kind: AgentAttachmentKind) => number;
  readonly modelCatalogCache: Readonly<{
    clear: () => void;
    read: () => Promise<AgentModelPage>;
    replace: (page: AgentModelPage) => void;
  }>;
  readonly multipartEnvelopeBytes: number;
  readonly projectOpenService: ProjectOpenService;
  readonly projectContexts: Map<string, ProjectRuntimeContext>;
  readonly projectRepository: ProjectRepository;
  readonly taskQueue: PersistentTaskQueue;
  readonly provider: AgentRuntimeProvider;
  readonly petProvider: WorkbenchPetProvider;
  readonly providerConnectionRepository: AgentProviderConnectionRepository;
  readonly readEffectiveGlobalSettings: (
    models?: readonly AgentModel[],
    engine?: AgentEngine,
  ) => Promise<AgentGlobalSettings>;
  readonly readAppInfo: (query?: AppInfoQuery) => Promise<AppInfoResponse>;
  readonly readAppUpdateProgress: () => Promise<AppUpdateProgressResponse>;
  readonly readEffectiveProjectDefaults: (
    projectId: string,
    models?: readonly AgentModel[],
    globalSettings?: AgentGlobalSettings,
  ) => Promise<AgentProjectDefaults>;
  readonly readInheritedTaskSettings: (
    projectId: string,
    models?: readonly AgentModel[],
  ) => Promise<AgentTaskSettings>;
  readonly readEffectiveTaskSettings: (
    projectId: string,
    taskId: string,
    models?: readonly AgentModel[],
  ) => Promise<AgentTaskSettings>;
  readonly readFileTree: (projectRoot: string, directoryPath?: string) => Promise<ProjectFileTree>;
  readonly readFileDownload: (projectRoot: string, path: string) => Promise<ProjectFileDownload>;
  readonly createProjectFile: (
    projectRoot: string,
    input: CreateProjectFileRequest,
  ) => Promise<Omit<CreateProjectFileResponse, "tree">>;
  readonly deleteProjectFile: (
    projectRoot: string,
    path: string,
  ) => Promise<Omit<DeleteProjectFileResponse, "tree">>;
  readonly renameProjectFile: (
    projectRoot: string,
    path: string,
    name: string,
  ) => Promise<Omit<RenameProjectFileResponse, "tree">>;
  readonly searchProjectFiles: AgentFileSearchProvider["search"];
  readonly stopProjectFileSearch: AgentFileSearchProvider["stop"];
  readonly readHostFileDirectory: (
    kind: HostFileKind,
    path?: string,
    options?: Readonly<{ includeHidden?: boolean }>,
  ) => Promise<HostFileListing>;
  readonly readProjectDirectory: (
    path?: string,
    options?: Readonly<{ includeHidden?: boolean }>,
  ) => Promise<ProjectDirectoryListing>;
  readonly readImageFile: (projectRoot: string, path: string) => Promise<ProjectImageFile>;
  readonly readProjectGitStatus: (
    projectRoot: string,
    query?: Omit<ProjectGitStatusQuery, "rootPath">,
  ) => Promise<ProjectGitStatus>;
  readonly createProjectBranch: (
    projectRoot: string,
    request: CreateProjectBranchRequest,
  ) => Promise<ProjectGitStatus>;
  readonly createProjectWorktree: (
    projectRoot: string,
    request: CreateProjectWorktreeRequest,
  ) => Promise<ProjectGitWorktree>;
  readonly readProjectWorktrees: (projectRoot: string) => Promise<ProjectGitWorktreePage>;
  readonly resolveProjectWorktree: (
    projectRoot: string,
    path: SwitchProjectWorktreeRequest["path"],
  ) => Promise<ProjectGitWorktree>;
  readonly readProjectGitHistory: (
    projectRoot: string,
    query: Omit<ProjectGitHistoryQuery, "rootPath">,
  ) => Promise<ProjectGitHistoryPage>;
  readonly readProjectGitCommitFiles: (
    projectRoot: string,
    query: Omit<ProjectGitCommitFilesQuery, "rootPath">,
  ) => Promise<ProjectGitCommitFilesPage>;
  readonly readProjectGitCommitFileDiff: (
    projectRoot: string,
    query: Omit<ProjectGitCommitFileDiffQuery, "rootPath">,
  ) => Promise<ProjectGitCommitFileDiff>;
  readonly switchProjectBranch: (
    projectRoot: string,
    request: SwitchProjectBranchRequest,
  ) => Promise<ProjectGitStatus>;
  readonly readSourceFile: (
    projectRoot: string,
    path: string,
    cursor?: number,
  ) => Promise<ProjectSourceFile>;
  readonly readScheduledTaskAttachment: (
    projectId: string,
    attachmentId: string,
  ) => Promise<ScheduledTaskAttachmentRecord | undefined>;
  readonly releaseProjectContext: (projectId: string) => Promise<void>;
  readonly resolveProviderTurnInput: (
    projectId: string,
    input: AgentPromptInput,
    provider?: AgentProvider,
    taskId?: string,
  ) => Promise<
    Readonly<{ attachmentIds: readonly string[]; providerInput: AgentProviderTurnInput }>
  >;
  readonly runIdempotent: RunIdempotent;
  readonly resolveProjectDirectory: (path: string) => Promise<string>;
  readonly resolveHostAttachment: (
    kind: HostFileKind,
    path: string,
  ) => Promise<HostAttachmentSource>;
  readonly settingsRepository: AgentSettingsRepository;
  readonly taskFromSnapshot: (
    snapshot: AgentTask,
    overrides?: Partial<Pick<AgentTask, "title">>,
  ) => AgentTask;
  readonly taskStartRecoveries: Map<string, TaskStartRecovery>;
  readonly toGitCommitHttpError: (error: GitCommitError) => MutationHttpError;
  readonly toPendingRequestHttpError: (error: PendingRequestResolutionError) => MutationHttpError;
}
