import { v4 as createUuid, validate as isUuid } from "uuid";
import { OptimizePromptResponseSchema } from "@codexly/protocol";
import {
  SavedPromptsSchema,
  type SavedPromptsRequest,
  type SharedSavedPrompt,
} from "@codexly/protocol";
import {
  AgentMutationErrorSchema,
  WebAccessStatusSchema,
  ServerConnectionsSchema,
  SubmitTaskResponseSchema,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  type ServerConnections,
  type ServerConnectionChange,
  type WebAccessStatus,
  type WebAccessChange,
  DiagnosticsResponseSchema,
  EventStreamMetricsResponseSchema,
  type EventStreamMetricsResponse,
  SaveDiagnosticsResponseSchema,
  type DiagnosticsResponse,
  type SaveDiagnosticsRequest,
  type SaveDiagnosticsResponse,
} from "@codexly/protocol";
import type { MutationOptions, ReadOptions } from "./http-client-options.js";
import { CodexlyHttpError, CodexlyMutationError } from "./http-client-errors.js";
import { projectPath } from "./http-client-transport.js";
export { buildProjectPdfFileUrl } from "./project-pdf-url.js";
export {
  CodexlyHttpError,
  CodexlyMutationError,
  CodexlyResponseError,
  buildProjectAttachmentUrl,
  buildProjectFileDownloadUrl,
  buildProjectImageFileUrl,
  buildTaskAttachmentUrl,
  buildWorkbenchPetAssetUrl,
  type AgentAttachmentUploadInput,
  type CodexlyClientOptions,
  type CodexlyRequestTimeouts,
  type ListTasksOptions,
  type MutationOptions,
  type PendingRequestResolution,
  type ReadOptions,
  type ReadTaskOptions,
  type UnauthorizedListener,
} from "./http-client-transport.js";
export { ProjectHttpClient, type ListFilesystemEntriesOptions } from "./http-client-projects.js";
export { TaskHttpClient } from "./http-client-tasks.js";

import { ApplicationPreferencesHttpClient } from "./http-client-application-preferences.js";

function lostResponse(error: unknown) {
  return (
    !(error instanceof CodexlyHttpError) ||
    (error instanceof CodexlyMutationError && error.code === "CONNECTION_UNAVAILABLE")
  );
}

export class CodexlyClient extends ApplicationPreferencesHttpClient {
  #connectionId: string | undefined;
  public get connectionId() {
    return this.#connectionId;
  }

  public forConnection(id: string): CodexlyClient {
    if (this.connectionId || !isUuid(id)) throw new Error("Invalid server connection");
    const prefix = `/v1/connections/${id}`;
    // 每个来源独享鉴权、事件和订阅状态。WebSocket、桌面资源协议和普通请求始终走同一个连接。
    const client = new CodexlyClient({
      baseUrl: `${this.baseUrl || globalThis.location.origin}${prefix}`,
      resourceBaseUrl: () => `${this.resourceBaseUrl()}${prefix}`,
      fetch: this.fetchImplementation,
      webSocketFactory: this.webSocketFactory,
      requestTimeouts: {
        queryMs: this.requestTimeouts.queryMs,
        readMs: this.requestTimeouts.readMs,
        ...(this.uploadTimeoutOverride === undefined
          ? {}
          : { mutationMs: this.uploadTimeoutOverride }),
      },
    });
    client.#connectionId = id;
    return client;
  }

  public getServerConnections(options: ReadOptions = {}): Promise<ServerConnections> {
    return this.read("/v1/connections", ServerConnectionsSchema, options, AgentMutationErrorSchema);
  }

  public override async submitTask(
    projectId: string,
    input: SubmitTaskRequest,
    options: MutationOptions = {},
  ): Promise<SubmitTaskResponse> {
    if (!this.connectionId || input.type !== "acp-prompt")
      return super.submitTask(projectId, input, options);
    const attempt = { ...options, idempotencyKey: options.idempotencyKey ?? createUuid() };
    try {
      return await super.submitTask(projectId, input, attempt);
    } catch (error) {
      if (attempt.signal?.aborted || !lostResponse(error)) throw error;
      // 远端可能已经消费了附件并开始执行。只读核对原提交，绝不重新发起投递。
      const lookup = () =>
        this.mutation(
          `${projectPath(projectId)}/submissions/receipt`,
          input,
          SubmitTaskResponseSchema,
          attempt,
          "POST",
          this.requestTimeouts.readMs,
        );
      try {
        return await lookup();
      } catch (lookupError) {
        attempt.signal?.throwIfAborted();
        if (lostResponse(lookupError) && (await this.waitForWorkbenchReconnect(attempt.signal)))
          return lookup();
        attempt.signal?.throwIfAborted();
        if (lookupError instanceof CodexlyMutationError && lookupError.status === 409)
          throw lookupError;
        throw error;
      }
    }
  }

  public updateServerConnections(
    revision: string,
    change: ServerConnectionChange,
  ): Promise<ServerConnections> {
    return this.request(
      "/v1/connections",
      ServerConnectionsSchema,
      {
        method: "PATCH",
        body: JSON.stringify({ revision, change }),
        headers: { "content-type": "application/json" },
      },
      AgentMutationErrorSchema,
      { timeoutMs: this.requestTimeouts.mutationMs },
    );
  }

  public async getWebAccess(options: ReadOptions = {}): Promise<WebAccessStatus> {
    return this.read("/v1/web-access", WebAccessStatusSchema, options, AgentMutationErrorSchema);
  }

  public async updateWebAccess(change: WebAccessChange): Promise<WebAccessStatus> {
    // 密钥只出现在本次请求体内，修订号负责冲突检测，避免进入通用写入回执。
    return this.request(
      "/v1/web-access",
      WebAccessStatusSchema,
      {
        body: JSON.stringify(change),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      },
      AgentMutationErrorSchema,
      { timeoutMs: this.requestTimeouts.mutationMs },
    );
  }

  public optimizePrompt(
    projectId: string,
    text: string,
    options: ReadOptions = {},
  ): Promise<{ text: string }> {
    options.signal?.throwIfAborted();
    return this.request(
      `/v1/projects/${encodeURIComponent(projectId)}/prompt-optimization`,
      OptimizePromptResponseSchema,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": createUuid() },
        body: JSON.stringify({ text }),
      },
      undefined,
      { timeoutMs: 150_000, ...options },
    );
  }

  public syncSavedPrompts(input: SavedPromptsRequest): Promise<SharedSavedPrompt[]> {
    return this.request("/v1/saved-prompts", SavedPromptsSchema, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": createUuid() },
      body: JSON.stringify(input),
    });
  }

  public saveDiagnostics(input: SaveDiagnosticsRequest): Promise<SaveDiagnosticsResponse> {
    return this.request(
      "/v1/diagnostics/archive",
      SaveDiagnosticsResponseSchema,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      undefined,
      { timeoutMs: 150_000 },
    );
  }

  public diagnosticsDownloadUrl(downloadId: string): string {
    return `${this.baseUrl}/v1/diagnostics/downloads/${encodeURIComponent(downloadId)}`;
  }

  public getPerformanceMetrics(options: ReadOptions = {}): Promise<EventStreamMetricsResponse> {
    return this.read("/v1/metrics/events", EventStreamMetricsResponseSchema, options);
  }

  public async getDiagnostics(options: ReadOptions = {}): Promise<DiagnosticsResponse> {
    return this.read("/v1/diagnostics", DiagnosticsResponseSchema, options);
  }
}
