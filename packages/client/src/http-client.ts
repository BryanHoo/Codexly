import { v4 as createUuid } from "uuid";
import { OptimizePromptResponseSchema } from "@codexly/protocol";
import {
  SavedPromptsSchema,
  type SavedPromptsRequest,
  type SharedSavedPrompt,
} from "@codexly/protocol";
import {
  DiagnosticsResponseSchema,
  EventStreamMetricsResponseSchema,
  type EventStreamMetricsResponse,
  SaveDiagnosticsResponseSchema,
  type DiagnosticsResponse,
  type SaveDiagnosticsRequest,
  type SaveDiagnosticsResponse,
} from "@codexly/protocol";
import type { ReadOptions } from "./http-client-options.js";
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

export class CodexlyClient extends ApplicationPreferencesHttpClient {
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
