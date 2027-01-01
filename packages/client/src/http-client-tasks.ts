import {
  AgentThreadMemorySchema,
  type AgentEngine,
  SubmitTaskResponseSchema,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  AgentAttachmentUploadResponseSchema,
  AddAgentQueuedSubmissionResponseSchema,
  AgentQueuedSubmissionListSchema,
  AgentBackgroundTerminalPageSchema,
  AgentMutationErrorSchema,
  AgentTaskPageSchema,
  AgentTaskSettingsResponseSchema,
  AgentTaskSnapshotResponseSchema,
  CompactAgentTaskResponseSchema,
  DeleteAgentQueuedSubmissionResponseSchema,
  ForkAgentTaskResponseSchema,
  OpenAgentTaskAttachmentResponseSchema,
  PinAgentTaskResponseSchema,
  RenameAgentTaskResponseSchema,
  ResolvePendingRequestResponseSchema,
  ReorderAgentQueuedSubmissionsResponseSchema,
  ReviewAgentTaskResponseSchema,
  StartAgentTaskResponseSchema,
  StartAgentQueuedSubmissionResponseSchema,
  StartAgentTurnResponseSchema,
  SteerAgentTurnResponseSchema,
  TerminateAgentBackgroundTerminalResponseSchema,
  UpdateAgentQueuedSubmissionResponseSchema,
  UnsubscribeAgentTaskResponseSchema,
  UploadAgentFeedbackResponseSchema,
  type AgentAttachmentUploadResponse,
  type AddAgentQueuedSubmissionResponse,
  type AgentBackgroundTerminalPage,
  type AgentPromptInput,
  type AgentQueuedSubmissionList,
  type AgentQueuedSubmissionStatus,
  type AgentTaskPage,
  type AgentTaskSettings,
  type AgentTaskSettingsResponse,
  type AgentTaskSnapshotResponse,
  type AgentTurnOptions,
  type CompactAgentTaskResponse,
  type DeleteAgentQueuedSubmissionResponse,
  type ForkAgentTaskRequest,
  type ForkAgentTaskResponse,
  type HostFileKind,
  type OpenAgentTaskAttachmentResponse,
  type PendingRequest,
  type PinAgentTaskResponse,
  type RenameAgentTaskResponse,
  type ResolvePendingRequestRequest,
  type ResolvePendingRequestResponse,
  type ReorderAgentQueuedSubmissionsResponse,
  type ReviewAgentTaskRequest,
  type ReviewAgentTaskResponse,
  type StartAgentTaskResponse,
  type StartAgentQueuedSubmissionResponse,
  type StartAgentTurnResponse,
  type SteerAgentTurnResponse,
  type TerminateAgentBackgroundTerminalResponse,
  type UpdateAgentQueuedSubmissionResponse,
  type UnsubscribeAgentTaskResponse,
  type UploadAgentFeedbackRequest,
  type UploadAgentFeedbackResponse,
} from "@codexly/protocol";
import { v4 as createUuid } from "uuid";

import {
  appendQuery,
  CodexlyResponseError,
  projectPath,
  taskPath,
  type AgentAttachmentUploadInput,
  type ListTasksOptions,
  type MutationOptions,
  type PendingRequestResolution,
  type ReadOptions,
  type ReadTaskOptions,
} from "./http-client-transport.js";
import { SessionHttpClient } from "./http-client-session.js";

export class TaskHttpClient extends SessionHttpClient {
  public submitTask(
    projectId: string,
    input: SubmitTaskRequest,
    options: MutationOptions = {},
  ): Promise<SubmitTaskResponse> {
    return this.mutation(
      `${projectPath(projectId)}/submissions`,
      input,
      SubmitTaskResponseSchema,
      options,
    );
  }
  public async listQueuedSubmissions(
    projectId: string,
    taskId: string,
    options: ReadOptions = {},
  ): Promise<AgentQueuedSubmissionList> {
    return this.read(
      `${taskPath(projectId, taskId)}/queue`,
      AgentQueuedSubmissionListSchema,
      options,
    );
  }

  public async addQueuedSubmission(
    projectId: string,
    taskId: string,
    input: AgentPromptInput,
    clientUserMessageId: string,
    options: MutationOptions = {},
  ): Promise<AddAgentQueuedSubmissionResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/queue`,
      { clientUserMessageId, input },
      AddAgentQueuedSubmissionResponseSchema,
      options,
    );
  }

  public async updateQueuedSubmission(
    projectId: string,
    taskId: string,
    queuedSubmissionId: string,
    input: AgentPromptInput,
    status: AgentQueuedSubmissionStatus,
    { expectedRevision, ...options }: MutationOptions & { expectedRevision?: number } = {},
  ): Promise<UpdateAgentQueuedSubmissionResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/queue/${encodeURIComponent(queuedSubmissionId)}`,
      { input, status, expectedRevision },
      UpdateAgentQueuedSubmissionResponseSchema,
      options,
      "PUT",
    );
  }

  public async deleteQueuedSubmission(
    projectId: string,
    taskId: string,
    queuedSubmissionId: string,
    { expectedRevision, ...options }: MutationOptions & { expectedRevision?: number } = {},
  ): Promise<DeleteAgentQueuedSubmissionResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/queue/${encodeURIComponent(queuedSubmissionId)}`,
      { expectedRevision },
      DeleteAgentQueuedSubmissionResponseSchema,
      options,
      "DELETE",
    );
  }

  public async reorderQueuedSubmissions(
    projectId: string,
    taskId: string,
    queuedSubmissionIds: readonly string[],
    { expectedIds, ...options }: MutationOptions & { expectedIds?: readonly string[] } = {},
  ): Promise<ReorderAgentQueuedSubmissionsResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/queue/reorder`,
      { queuedSubmissionIds, expectedIds },
      ReorderAgentQueuedSubmissionsResponseSchema,
      options,
      "PUT",
    );
  }

  public async startQueuedSubmission(
    projectId: string,
    taskId: string,
    queuedSubmissionId?: string,
    options: MutationOptions & { expectedTurnId?: string; expectedRevision?: number } = {},
  ): Promise<StartAgentQueuedSubmissionResponse> {
    const { expectedRevision, expectedTurnId } = options;
    return this.mutation(
      `${taskPath(projectId, taskId)}/queue/start`,
      { queuedSubmissionId, expectedRevision, expectedTurnId },
      StartAgentQueuedSubmissionResponseSchema,
      options,
    );
  }

  public async listTasks(
    projectId: string,
    options: ListTasksOptions = {},
    requestOptions: ReadOptions = {},
  ): Promise<AgentTaskPage> {
    const path = appendQuery(`${projectPath(projectId)}/tasks`, options);
    return this.read(path, AgentTaskPageSchema, requestOptions);
  }

  public async readTask(
    projectId: string,
    taskId: string,
    options: ReadTaskOptions = {},
  ): Promise<AgentTaskSnapshotResponse> {
    const { cursor, summary, ...readOptions } = options;
    return this.read(
      appendQuery(taskPath(projectId, taskId), { cursor, summary }),
      AgentTaskSnapshotResponseSchema,
      readOptions,
    );
  }

  public async downloadTaskConversation(projectId: string, taskId: string): Promise<Blob> {
    const path = taskPath(projectId, taskId) + "?export=conversation";
    const response = await this.fetchResponse(path, { cache: "no-store" });
    if (!response.headers.get("content-type")?.startsWith("application/json")) {
      throw new CodexlyResponseError("Conversation export is not JSON");
    }
    return response.blob();
  }

  public async openTaskAttachment(
    projectId: string,
    taskId: string,
    attachmentId: string,
    options: MutationOptions = {},
  ): Promise<OpenAgentTaskAttachmentResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/attachments/${encodeURIComponent(attachmentId)}/open`,
      {},
      OpenAgentTaskAttachmentResponseSchema,
      options,
    );
  }

  public async readThreadMemory(projectId: string, taskId: string, options: ReadOptions = {}) {
    return this.read(`${taskPath(projectId, taskId)}/memory`, AgentThreadMemorySchema, options);
  }

  public async listBackgroundTerminals(
    projectId: string,
    taskId: string,
    options: ReadOptions = {},
  ): Promise<AgentBackgroundTerminalPage> {
    return this.read(
      `${taskPath(projectId, taskId)}/background-terminals`,
      AgentBackgroundTerminalPageSchema,
      options,
    );
  }

  public async terminateBackgroundTerminal(
    projectId: string,
    taskId: string,
    terminalId: string,
    options: MutationOptions = {},
  ): Promise<TerminateAgentBackgroundTerminalResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/background-terminals/${encodeURIComponent(terminalId)}/terminate`,
      {},
      TerminateAgentBackgroundTerminalResponseSchema,
      options,
    );
  }

  public async getTaskSettings(
    projectId: string,
    taskId: string,
    options: ReadOptions = {},
  ): Promise<AgentTaskSettingsResponse> {
    return this.read(
      `${taskPath(projectId, taskId)}/settings`,
      AgentTaskSettingsResponseSchema,
      options,
    );
  }

  public async updateTaskSettings(
    projectId: string,
    taskId: string,
    settings: AgentTaskSettings,
    options: MutationOptions = {},
  ): Promise<AgentTaskSettingsResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/settings`,
      settings,
      AgentTaskSettingsResponseSchema,
      options,
      "PUT",
    );
  }

  public async startTask(
    projectId: string,
    options: MutationOptions = {},
  ): Promise<StartAgentTaskResponse> {
    return this.mutation(
      `${projectPath(projectId)}/tasks`,
      {},
      StartAgentTaskResponseSchema,
      options,
    );
  }

  public async startWorktreeTask(
    projectId: string,
    request: { rootPath: string; worktreePath: string; engine?: AgentEngine },
    options: MutationOptions = {},
  ): Promise<StartAgentTaskResponse> {
    return this.mutation(
      `${projectPath(projectId)}/tasks`,
      request,
      StartAgentTaskResponseSchema,
      options,
    );
  }

  public async pinTask(
    projectId: string,
    taskId: string,
    pinned: boolean,
    options: MutationOptions = {},
  ): Promise<PinAgentTaskResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/pin`,
      { pinned },
      PinAgentTaskResponseSchema,
      options,
      "PUT",
    );
  }

  public async renameTask(
    projectId: string,
    taskId: string,
    title: string,
    { expectedTitle, ...options }: MutationOptions & { expectedTitle?: string } = {},
  ): Promise<RenameAgentTaskResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/rename`,
      { title, expectedTitle },
      RenameAgentTaskResponseSchema,
      options,
    );
  }

  public async unsubscribeTask(
    projectId: string,
    taskId: string,
  ): Promise<UnsubscribeAgentTaskResponse> {
    return this.request(
      `${taskPath(projectId, taskId)}/unsubscribe`,
      UnsubscribeAgentTaskResponseSchema,
      { body: "{}", headers: { "content-type": "application/json" }, method: "POST" },
    );
  }

  public async startReview(
    projectId: string,
    taskId: string,
    input: ReviewAgentTaskRequest,
    options: MutationOptions = {},
  ): Promise<ReviewAgentTaskResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/review`,
      input,
      ReviewAgentTaskResponseSchema,
      options,
    );
  }

  public async compactTask(
    projectId: string,
    taskId: string,
    options: MutationOptions = {},
  ): Promise<CompactAgentTaskResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/compact`,
      {},
      CompactAgentTaskResponseSchema,
      options,
    );
  }

  public async forkTask(
    projectId: string,
    taskId: string,
    input: ForkAgentTaskRequest,
    options: MutationOptions = {},
  ): Promise<ForkAgentTaskResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/fork`,
      input,
      ForkAgentTaskResponseSchema,
      options,
    );
  }

  public async uploadFeedback(
    projectId: string,
    taskId: string,
    input: UploadAgentFeedbackRequest,
    options: MutationOptions = {},
  ): Promise<UploadAgentFeedbackResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/feedback`,
      input,
      UploadAgentFeedbackResponseSchema,
      options,
    );
  }

  public async uploadAttachment(
    projectId: string,
    input: AgentAttachmentUploadInput,
    options: MutationOptions = {},
  ): Promise<AgentAttachmentUploadResponse> {
    const body = new FormData();
    body.set("attachment", input.content, input.name);
    // 默认给超过 1 MiB 的部分按每 MiB 4 秒留出传输时间，避免大附件与小请求共用截止时间。
    // 显式设置的超时和调用方取消信号仍然优先，超时后不自动重发写请求。
    const extraMiB = Math.max(0, Math.ceil(input.content.size / 1_048_576) - 1);
    return this.request(
      `${projectPath(projectId)}/attachments/${input.kind}`,
      AgentAttachmentUploadResponseSchema,
      {
        body,
        headers: {
          "idempotency-key": options.idempotencyKey ?? createUuid(),
        },
        method: "POST",
      },
      AgentMutationErrorSchema,
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: this.uploadTimeoutOverride ?? this.requestTimeouts.mutationMs + extraMiB * 4_000,
      },
    );
  }

  public async importHostAttachment(
    projectId: string,
    kind: HostFileKind | "auto",
    path: string,
    options: MutationOptions = {},
  ): Promise<AgentAttachmentUploadResponse> {
    return this.mutation(
      `${projectPath(projectId)}/attachments/${kind}/host`,
      { path },
      AgentAttachmentUploadResponseSchema,
      options,
    );
  }

  public async startTurn(
    projectId: string,
    taskId: string,
    input: AgentPromptInput,
    turnOptions: AgentTurnOptions,
    options: MutationOptions = {},
  ): Promise<StartAgentTurnResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/turns`,
      { input, options: turnOptions },
      StartAgentTurnResponseSchema,
      options,
    );
  }

  public async steerTurn(
    projectId: string,
    taskId: string,
    turnId: string,
    input: AgentPromptInput,
    options: MutationOptions = {},
  ): Promise<SteerAgentTurnResponse> {
    return this.mutation(
      `${taskPath(projectId, taskId)}/turns/${encodeURIComponent(turnId)}/steer`,
      { input, taskId },
      SteerAgentTurnResponseSchema,
      options,
    );
  }

  public async resolvePendingRequest<T extends PendingRequest>(
    request: T,
    resolution: PendingRequestResolution<T>,
    options: MutationOptions = {},
  ): Promise<ResolvePendingRequestResponse> {
    const body = {
      itemId: request.itemId,
      projectId: request.projectId,
      resolution,
      taskId: request.taskId,
      turnId: request.turnId,
      type: request.type,
    } as ResolvePendingRequestRequest;
    return this.mutation(
      `${taskPath(request.projectId, request.taskId)}/pending-requests/${encodeURIComponent(request.requestId)}/resolve`,
      body,
      ResolvePendingRequestResponseSchema,
      options,
    );
  }
}
