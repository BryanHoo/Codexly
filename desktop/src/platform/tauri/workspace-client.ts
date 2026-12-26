import type { CreateProjectFileRequest, CreateProjectFileResponse } from "@codexly/protocol";
import type { AgentEngine } from "@codexly/protocol";
import type { ProjectTextFile, ProjectTextFileRevision, SaveProjectTextFileRequest, SaveProjectTextFileResponse } from "@codexly/protocol";
import type { CreateTaskWorktreeResponse, StartAgentTaskResponse } from "@codexly/protocol";
import type {
  AgentAttachmentUploadInput,
  ListFilesystemEntriesOptions,
  MutationOptions,
  ProjectFileReadOptions,
  ReadOptions,
} from "@/platform/native-client-types.js";
import type {
  AgentAttachmentUploadResponse,
  DiscardProjectChangesRequest,
  CommitProjectChangesRequest,
  PushProjectCommitsRequest,
  PushProjectCommitsResponse,
  CommitProjectChangesResponse,
  CreateProjectBranchRequest,
  CreateProjectWorktreeRequest,
  DeleteProjectFileRequest,
  DeleteProjectFileResponse,
  ProjectFileSearchPage,
  ProjectFileTree,
  ProjectGitCommitFileDiff,
  ProjectGitCommitFileDiffQuery,
  ProjectGitCommitFilesPage,
  ProjectGitCommitFilesQuery,
  ProjectGitHistoryPage,
  ProjectGitHistoryQuery,
  ProjectGitStatus,
  ProjectGitStatusQuery,
  ProjectGitWorktreePage,
  ProjectSourceFile,
  RenameProjectFileRequest,
  RenameProjectFileResponse,
  StopProjectFileSearchResponse,
  SwitchProjectBranchRequest,
  GenerateCommitMessageRequest,
  GenerateCommitMessageResponse,
  HostFileKind,
  HostFileListing,
  OpenAgentTaskAttachmentResponse,
  OpenProjectRequest,
  OpenProjectResponse,
  ProjectOpenCapabilitiesResponse,
} from "@/protocol/index.js";

import { TauriNativeClient } from "./native-client.js";
import { v4 as createUuid } from "uuid";
import { buildNativeAssetUrl, buildNativeTaskAttachmentUrl } from "../native-asset-url.js";

export class TauriWorkspaceClient extends TauriNativeClient {
  private uploadTail = Promise.resolve();
  public async createTaskWorktree(projectId: string, rootPath: string, input: CreateProjectWorktreeRequest): Promise<Pick<CreateTaskWorktreeResponse, "worktree">> {
    return this.call("create_task_worktree", { projectId, rootPath, input });
  }

  public async startWorktreeTask(projectId: string, input: { rootPath: string; worktreePath: string; engine?: AgentEngine }): Promise<StartAgentTaskResponse> {
    // 原生负责工作树授权和 ACP 任务的幂等创建。
    const response = await this.call<StartAgentTaskResponse>("start_worktree_task", {
      projectId,
      input,
      agentRuntime: "acp",
    });
    this.taskProjects.set(response.task.id, projectId);
    return response;
  }

  public async getProjectPdfFileUrl(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    options: ProjectFileReadOptions = {},
  ): Promise<string> {
    const filePath = await this.call<string>("get_project_pdf_file", {
      projectId,
      rootPath: rootPath ?? null,
      path,
      taskId: options.taskId ?? null,
    });
    return buildNativeAssetUrl(filePath);
  }

  public async cacheProjectImage(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    options: ProjectFileReadOptions = {},
  ): Promise<string> {
    const response = await this.call<AgentAttachmentUploadResponse>("cache_project_image", {
      path,
      projectId,
      rootPath: rootPath ?? null,
      taskId: options.taskId ?? null,
    });
    return buildNativeAssetUrl(response.attachment.id);
  }

  public async listHostFiles(
    kind: HostFileKind,
    path?: string,
    options: ListFilesystemEntriesOptions = {},
  ): Promise<HostFileListing> {
    return this.call("list_host_files", {
      includeHidden: options.includeHidden === true,
      kind,
      path: path ?? null,
    });
  }

  public async uploadAttachment(
    projectId: string,
    input: AgentAttachmentUploadInput,
    _options: MutationOptions = {},
  ): Promise<AgentAttachmentUploadResponse> {
    const headers = {
      "x-codeagent-kind": input.kind,
      "x-codeagent-name": encodeUtf8Header(input.name),
      "x-codeagent-project-id": projectId,
    };
    // 多附件提交会并发调用这里，串行读取分片以限制 WebView 和 IPC 的内存峰值。
    const upload = this.uploadTail.then(async () => {
      const chunk = 2 * 1024 * 1024;
      const file = input.content;
      if (file.size <= chunk)
        return this.callRaw<AgentAttachmentUploadResponse>("upload_attachment", new Uint8Array(await file.arrayBuffer()), headers);
      const id = createUuid();
      for (let offset = 0; offset < file.size; offset += chunk) {
        const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
        const result = await this.callRaw<AgentAttachmentUploadResponse | null>("upload_attachment", bytes, {
          ...headers,
          "x-codeagent-upload": id,
          "x-codeagent-offset": String(offset),
          "x-codeagent-total": String(file.size),
        });
        if (result && offset + bytes.length === file.size) return result;
      }
      throw new Error("ATTACHMENT_UPLOAD_FAILED");
    });
    this.uploadTail = upload.then(() => undefined, () => undefined);
    return upload;
  }

  public async importHostAttachment(
    projectId: string,
    kind: HostFileKind | "auto",
    path: string,
    _options: MutationOptions = {},
  ): Promise<AgentAttachmentUploadResponse> {
    return this.call("import_host_attachment", { kind, path, projectId });
  }

  public getTaskAttachmentUrl(
    projectId: string,
    taskId: string,
    attachmentId: string,
  ): string {
    return buildNativeTaskAttachmentUrl(projectId, taskId, attachmentId, "legacy");
  }

  public async openTaskAttachment(
    projectId: string,
    taskId: string,
    attachmentId: string,
    _options: MutationOptions = {},
  ): Promise<OpenAgentTaskAttachmentResponse> {
    const runtime = await this.applicationRuntime();
    return this.invokeCommand("open_task_attachment", { attachmentId, projectId, taskId, ...(runtime === "acp" ? { agentRuntime: "acp" } : {}) });
  }

  public async getProjectOpenCapabilities(
    _options: ReadOptions = {},
  ): Promise<ProjectOpenCapabilitiesResponse> {
    return this.invokeCommand("get_project_open_capabilities");
  }

  public async openProject(
    projectId: string,
    rootPath: string | undefined,
    input: OpenProjectRequest,
    _options: MutationOptions = {},
  ): Promise<OpenProjectResponse> {
    return this.call("open_project", {
      input: {
        appId: input.appId,
        fallbackToExistingAncestor: input.fallbackToExistingAncestor ?? null,
        path: input.path ?? null,
        taskId: input.taskId ?? null,
      },
      projectId,
      rootPath: rootPath ?? null,
    });
  }

  public async switchProjectBranch(
    projectId: string,
    rootPath: string,
    input: SwitchProjectBranchRequest,
    _options: MutationOptions = {},
  ): Promise<ProjectGitStatus> {
    return this.call("switch_project_branch", { input, projectId, rootPath });
  }

  public async createProjectBranch(
    projectId: string,
    rootPath: string,
    input: CreateProjectBranchRequest,
    _options: MutationOptions = {},
  ): Promise<ProjectGitStatus> {
    return this.call("create_project_branch", { input, projectId, rootPath });
  }

  public async listProjectWorktrees(
    projectId: string,
    rootPath: string,
    _options: ReadOptions = {},
  ): Promise<ProjectGitWorktreePage> {
    return this.call("list_project_worktrees", { projectId, rootPath });
  }

  public async optimizePrompt(projectId: string, text: string, options: MutationOptions = {}): Promise<{ text: string }> {
    // 原生宿主按辅助生成设置选择引擎，Claude 单引擎无需预热 Codex。
    options.signal?.throwIfAborted();
    const runtime = await this.applicationRuntime();
    if (runtime !== "acp") return this.invokeCommand("optimize_prompt", {projectId,text});
    return this.callCancellable("optimize_prompt", { projectId, text, agentRuntime: "acp" }, options.signal);
  }

  public async generateCommitMessage(
    projectId: string,
    rootPath: string,
    input: GenerateCommitMessageRequest,
    options: MutationOptions = {},
  ): Promise<GenerateCommitMessageResponse> {
    options.signal?.throwIfAborted();
    if (await this.applicationRuntime() === "acp")
      return this.callCancellable("generate_commit_message", {input,projectId,rootPath,agentRuntime:"acp"}, options.signal);
    // Claude 分支由原生宿主按需启动，不先初始化 Codex。
    if (input.engine === "claude") return this.invokeCommand("generate_commit_message", { input, projectId, rootPath });
    return this.call("generate_commit_message", { input, projectId, rootPath });
  }

  public async discardProjectChanges(projectId: string, rootPath: string, input: DiscardProjectChangesRequest): Promise<ProjectGitStatus> {
    return this.call("discard_project_changes", { input, projectId, rootPath });
  }

  public async commitProjectChanges(
    projectId: string,
    rootPath: string,
    input: CommitProjectChangesRequest,
    _options: MutationOptions = {},
  ): Promise<CommitProjectChangesResponse> {
    return this.call("commit_project_changes", { input, projectId, rootPath });
  }

  public async pushProjectCommits(
    projectId: string,
    rootPath: string,
    input: PushProjectCommitsRequest,
    _options: MutationOptions = {},
  ): Promise<PushProjectCommitsResponse> {
    return this.call("push_project_commits", { input, projectId, rootPath });
  }

  public async getProjectGitStatus(
    projectId: string,
    input: ProjectGitStatusQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitStatus> {
    return this.callCancellable(
      "get_project_git_status",
      {
        input,
        projectId,
      },
      options.signal,
    );
  }

  public async getProjectGitHistory(
    projectId: string,
    input: ProjectGitHistoryQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitHistoryPage> {
    return this.callCancellable("get_project_git_history", { input, projectId }, options.signal);
  }

  public async getProjectGitCommitFiles(
    projectId: string,
    input: ProjectGitCommitFilesQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitCommitFilesPage> {
    return this.callCancellable(
      "get_project_git_commit_files",
      { input, projectId },
      options.signal,
    );
  }

  public async getProjectGitCommitFileDiff(
    projectId: string,
    input: ProjectGitCommitFileDiffQuery,
    options: ReadOptions = {},
  ): Promise<ProjectGitCommitFileDiff> {
    return this.callCancellable(
      "get_project_git_commit_file_diff",
      { input, projectId },
      options.signal,
    );
  }

  public async listProjectFiles(
    projectId: string,
    rootPath: string,
    directoryPath: string | null,
    options: ReadOptions = {},
  ): Promise<ProjectFileTree> {
    return this.callCancellable(
      "list_project_files",
      { directoryPath, projectId, rootPath },
      options.signal,
    );
  }

  public async searchProjectFiles(
    projectId: string,
    rootPath: string,
    query: string,
    sessionId: string,
    options: ReadOptions & { cursor?: string } = {},
  ): Promise<ProjectFileSearchPage> {
    options.signal?.throwIfAborted();
    const stopSearch = () => {
      // 直接发送停止命令，避免取消路径再次等待运行时初始化。
      void this.invokeNative("stop_project_file_search", { projectId, rootPath, sessionId }).catch(
        () => undefined,
      );
    };
    options.signal?.addEventListener("abort", stopSearch, { once: true });
    try {
      return await this.call("search_project_files", {
        projectId,
        query,
        rootPath,
        sessionId,
        ...(options.cursor ? { cursor: options.cursor } : {}),
      });
    } finally {
      options.signal?.removeEventListener("abort", stopSearch);
    }
  }

  public async stopProjectFileSearch(
    projectId: string,
    rootPath: string,
    sessionId: string,
    _options: MutationOptions = {},
  ): Promise<StopProjectFileSearchResponse> {
    return this.call("stop_project_file_search", { projectId, rootPath, sessionId });
  }

  public async createProjectFile(projectId: string, rootPath: string, input: CreateProjectFileRequest, _options: MutationOptions = {}): Promise<CreateProjectFileResponse> {
    return this.call("create_project_file", { input, projectId, rootPath });
  }

  public async renameProjectFile(
    projectId: string,
    rootPath: string,
    input: RenameProjectFileRequest,
    _options: MutationOptions = {},
  ): Promise<RenameProjectFileResponse> {
    return this.call("rename_project_file", { input, projectId, rootPath });
  }

  public async deleteProjectFile(
    projectId: string,
    rootPath: string,
    input: DeleteProjectFileRequest,
    _options: MutationOptions = {},
  ): Promise<DeleteProjectFileResponse> {
    return this.call("delete_project_file", { input, projectId, rootPath });
  }

  public async readProjectTextFile(projectId: string, rootPath: string | undefined, path: string, options: ReadOptions = {}): Promise<ProjectTextFile> {
    // 未启动的 IPC 可以取消；已启动的原生读取由共享会话合并并复用其结果。
    options.signal?.throwIfAborted();
    const result = await this.invokeCommand<ProjectTextFile>("read_project_text_file", {projectId, rootPath, path});
    options.signal?.throwIfAborted();
    return result;
  }

  public async readProjectTextFileRevision(projectId: string, rootPath: string | undefined, path: string, options: ReadOptions = {}): Promise<ProjectTextFileRevision> {
    options.signal?.throwIfAborted();
    const result = await this.invokeCommand<ProjectTextFileRevision>("read_project_text_file_revision", {projectId, rootPath, path});
    options.signal?.throwIfAborted();
    return result;
  }

  public async saveProjectTextFile(projectId: string, rootPath: string | undefined, input: SaveProjectTextFileRequest): Promise<SaveProjectTextFileResponse> {
    return this.call("save_project_text_file", {projectId, rootPath, input});
  }

  public async readProjectSourceFile(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    cursor?: number,
    options: ProjectFileReadOptions = {},
  ): Promise<ProjectSourceFile> {
    return this.call("read_project_source_file", {
      cursor: cursor ?? null,
      path,
      projectId,
      rootPath: rootPath ?? null,
      taskId: options.taskId ?? null,
    });
  }
}

function encodeUtf8Header(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
