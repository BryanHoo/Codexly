import type { ReadOptions, MutationOptions } from "./http-client-options.js";
export type { ReadOptions, MutationOptions } from "./http-client-options.js";
import {
  AccessStatusResponseSchema,
  AgentCapabilitiesSchema,
  AgentGlobalSettingsResponseSchema,
  AgentModelPageSchema,
  AgentMutationErrorSchema,
  AgentProviderConnectionMutationResponseSchema,
  AgentProviderConnectionStatusSchema,
  AppUpdateProgressResponseSchema,
  HealthResponseSchema,
  ConfigureCustomProviderResponseSchema,
  StartOfficialProviderLoginResponseSchema,
  WorkbenchPetCatalogResponseSchema,
  WorkbenchPetDownloadResponseSchema,
  TEMPORARY_TASK_API_PATH,
  TEMPORARY_TASK_SCOPE_ID,
  type AccessStatusResponse,
  type AgentAttachmentKind,
  type AgentCapabilities,
  type AgentGlobalSettings,
  type AgentGlobalSettingsResponse,
  type AgentModelPage,
  type AgentProviderConnectionMutationResponse,
  type AgentProviderConnectionStatus,
  type AppInfoResponse,
  type AppInfoQuery,
  type AppUpdateProgressResponse,
  type HealthResponse,
  type InstallAppUpdateResponse,
  type ConfigureCustomProviderRequest,
  type ConfigureCustomProviderResponse,
  type PendingRequest,
  type ResolvePendingRequestRequest,
  type StartOfficialProviderLoginResponse,
  type WorkbenchPetCatalogResponse,
  type WorkbenchPetDownloadResponse,
} from "@codexly/protocol";
import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { v4 as createUuid } from "uuid";

import {
  CompatibleAppInfoResponseSchema,
  CompatibleInstallAppUpdateResponseSchema,
  discardLegacyAppInfoFields,
} from "./app-update-response.js";

import {
  startAgentEventSubscription,
  type SubscribeAgentEventsOptions,
  type WebSocketFactory,
} from "./event-client.js";

import { CodexlyResponseError, readHttpError } from "./http-client-errors.js";
export {
  CodexlyHttpError,
  CodexlyMutationError,
  CodexlyResponseError,
} from "./http-client-errors.js";

type ClientAccessStatus = AccessStatusResponse &
  Readonly<{ remoteFiles?: true; serverConnections?: true }>;

const APP_UPDATE_REQUEST_TIMEOUT_MS = 150_000;

export interface CodexlyClientOptions {
  baseUrl?: string;
  /** 原生浏览器资源由受限协议读取，普通 Web 连接复用 API 基址。 */
  resourceBaseUrl?: () => string;
  fetch?: typeof globalThis.fetch;
  requestTimeouts?: Partial<CodexlyRequestTimeouts>;
  webSocketFactory?: WebSocketFactory;
}

export type CodexlyRequestTimeouts = Readonly<{
  mutationMs: number;
  queryMs: number;
  readMs: number;
}>;

export type ReadTaskOptions = ReadOptions & Readonly<{ cursor?: string; summary?: boolean }>;

export type AgentAttachmentUploadInput = Readonly<{
  content: Blob;
  kind: AgentAttachmentKind;
  name: string;
}>;

export type { ListTasksOptions } from "@codexly/protocol";

export type UnauthorizedListener = () => void;

export type PendingRequestResolution<T extends PendingRequest> = Extract<
  ResolvePendingRequestRequest,
  { type: T["type"] }
>["resolution"];

export function appendQuery(
  path: string,
  values: Readonly<Record<string, boolean | string | number | undefined>>,
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) {
      query.set(key, String(value));
    }
  }
  const encoded = query.toString();
  return encoded ? `${path}?${encoded}` : path;
}

export function projectPath(projectId: string): string {
  if (projectId === TEMPORARY_TASK_SCOPE_ID) {
    return TEMPORARY_TASK_API_PATH;
  }
  return `/v1/projects/${encodeURIComponent(projectId)}`;
}

export function taskPath(projectId: string, taskId: string): string {
  return `${projectPath(projectId)}/tasks/${encodeURIComponent(taskId)}`;
}

export function buildCommandOutputUrl(projectId: string, taskId: string, id: string): string {
  return `${taskPath(projectId, taskId)}/command-output/${encodeURIComponent(id)}`;
}

export function buildTaskAttachmentUrl(
  baseUrl: string,
  projectId: string,
  taskId: string,
  attachmentId: string,
): string {
  return `${baseUrl.replace(/\/$/u, "")}${taskPath(projectId, taskId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function buildProjectImageFileUrl(
  baseUrl: string,
  projectId: string,
  path: string,
  rootPath?: string,
  taskId?: string,
): string {
  const requestPath = appendQuery(`${projectPath(projectId)}/files/image`, {
    path,
    rootPath,
    taskId,
  });
  return `${baseUrl.replace(/\/$/u, "")}${requestPath}`;
}

export function buildProjectFileDownloadUrl(
  baseUrl: string,
  projectId: string,
  path: string,
  rootPath?: string,
  taskId?: string,
): string {
  // 临时任务没有浏览器侧 Project 根目录，空字符串不能进入查询参数校验。
  const requestPath = appendQuery(`${projectPath(projectId)}/files/download`, {
    path,
    taskId,
    rootPath: rootPath === "" ? undefined : rootPath,
  });
  return `${baseUrl.replace(/\/$/u, "")}${requestPath}`;
}

export function buildProjectAttachmentUrl(
  baseUrl: string,
  projectId: string,
  attachmentId: string,
): string {
  return `${baseUrl.replace(/\/$/u, "")}${projectPath(projectId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function buildWorkbenchPetAssetUrl(assetId: string, baseUrl = ""): string {
  return `${baseUrl.replace(/\/$/u, "")}/v1/pets/assets/${encodeURIComponent(assetId)}`;
}

export class CodexlyTransport {
  protected readonly baseUrl: string;
  protected readonly resourceBaseUrl: () => string;
  protected readonly fetchImplementation: typeof globalThis.fetch;
  protected readonly requestTimeouts: CodexlyRequestTimeouts;
  protected readonly uploadTimeoutOverride: number | undefined;
  protected readonly webSocketFactory: WebSocketFactory;
  protected readonly unauthorizedListeners = new Set<UnauthorizedListener>();
  #projectCapacityListener: (() => void) | undefined;

  public constructor(options: CodexlyClientOptions = {}) {
    this.baseUrl = options.baseUrl?.replace(/\/$/u, "") ?? "";
    this.resourceBaseUrl = options.resourceBaseUrl ?? (() => this.baseUrl);
    this.fetchImplementation = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.uploadTimeoutOverride = options.requestTimeouts?.mutationMs;
    this.requestTimeouts = {
      mutationMs: options.requestTimeouts?.mutationMs ?? 60_000,
      queryMs: options.requestTimeouts?.queryMs ?? 30_000,
      readMs: options.requestTimeouts?.readMs ?? 15_000,
    };
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  public getWorkbenchPetAssetUrl(assetId: string): string {
    return buildWorkbenchPetAssetUrl(assetId, this.resourceBaseUrl());
  }

  public getProjectAttachmentUrl(projectId: string, attachmentId: string): string {
    return buildProjectAttachmentUrl(this.resourceBaseUrl(), projectId, attachmentId);
  }

  public getTaskAttachmentUrl(projectId: string, taskId: string, attachmentId: string): string {
    return buildTaskAttachmentUrl(this.resourceBaseUrl(), projectId, taskId, attachmentId);
  }

  public getCommandOutputUrl(projectId: string, taskId: string, outputId: string): string {
    return (
      this.resourceBaseUrl().replace(/\/$/u, "") +
      buildCommandOutputUrl(projectId, taskId, outputId)
    );
  }

  public async getHealth(options: ReadOptions = {}): Promise<HealthResponse> {
    return this.read("/v1/health", HealthResponseSchema, options);
  }

  public async getAppInfo(options: ReadOptions & AppInfoQuery = {}): Promise<AppInfoResponse> {
    const path = appendQuery("/v1/app-info", { refresh: options.refresh });
    return discardLegacyAppInfoFields(
      await this.read(path, CompatibleAppInfoResponseSchema, options),
    );
  }

  public async getAppUpdateProgress(options: ReadOptions = {}): Promise<AppUpdateProgressResponse> {
    return this.read("/v1/app-update/progress", AppUpdateProgressResponseSchema, options);
  }

  public async installAppUpdate(
    version: string,
    options: MutationOptions = {},
  ): Promise<InstallAppUpdateResponse> {
    const response = await this.mutation(
      "/v1/app-update",
      { version },
      CompatibleInstallAppUpdateResponseSchema,
      options,
      "POST",
      APP_UPDATE_REQUEST_TIMEOUT_MS,
    );
    return discardLegacyAppInfoFields(response);
  }

  public async getAccessStatus(options: ReadOptions = {}): Promise<ClientAccessStatus> {
    return this.read("/v1/access", AccessStatusResponseSchema, options);
  }

  public async pairAccess(code: string): Promise<ClientAccessStatus> {
    return this.request(
      "/v1/access/pair",
      AccessStatusResponseSchema,
      {
        body: JSON.stringify({ code }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
      AgentMutationErrorSchema,
      { timeoutMs: this.requestTimeouts.mutationMs },
    );
  }

  public async logoutAccess(): Promise<ClientAccessStatus> {
    return this.request(
      "/v1/access/logout",
      AccessStatusResponseSchema,
      { body: "{}", headers: { "content-type": "application/json" }, method: "POST" },
      AgentMutationErrorSchema,
      { timeoutMs: this.requestTimeouts.mutationMs },
    );
  }

  public subscribeUnauthorized(listener: UnauthorizedListener): () => void {
    this.unauthorizedListeners.add(listener);
    return () => this.unauthorizedListeners.delete(listener);
  }

  public setProjectCapacityListener(listener: () => void): void {
    this.#projectCapacityListener = listener;
  }

  public async getCapabilities(options: ReadOptions = {}): Promise<AgentCapabilities> {
    return this.read("/v1/capabilities", AgentCapabilitiesSchema, options);
  }

  public async listModels(options: ReadOptions = {}): Promise<AgentModelPage> {
    return this.read("/v1/models", AgentModelPageSchema, options);
  }

  public async getProviderConnection(
    options: ReadOptions = {},
  ): Promise<AgentProviderConnectionStatus> {
    return this.read("/v1/provider-connection", AgentProviderConnectionStatusSchema, options);
  }

  public async startOfficialProviderLogin(
    options: MutationOptions = {},
  ): Promise<StartOfficialProviderLoginResponse> {
    return this.mutation(
      "/v1/provider-connection/official-login",
      {},
      StartOfficialProviderLoginResponseSchema,
      options,
    );
  }

  public async cancelProviderLogin(
    loginId: string,
    options: MutationOptions = {},
  ): Promise<AgentProviderConnectionMutationResponse> {
    return this.mutation(
      "/v1/provider-connection/official-login/cancel",
      { loginId },
      AgentProviderConnectionMutationResponseSchema,
      options,
    );
  }

  public async configureCustomProvider(
    input: ConfigureCustomProviderRequest,
    options: MutationOptions = {},
  ): Promise<ConfigureCustomProviderResponse> {
    return this.mutation(
      "/v1/provider-connection/custom",
      input,
      ConfigureCustomProviderResponseSchema,
      options,
      "PUT",
    );
  }

  public async logoutProvider(
    options: MutationOptions = {},
  ): Promise<AgentProviderConnectionMutationResponse> {
    return this.mutation(
      "/v1/provider-connection/logout",
      {},
      AgentProviderConnectionMutationResponseSchema,
      options,
    );
  }

  public async getGlobalSettings(options: ReadOptions = {}): Promise<AgentGlobalSettingsResponse> {
    return this.read("/v1/settings", AgentGlobalSettingsResponseSchema, options);
  }

  public async listWorkbenchPets(options: ReadOptions = {}): Promise<WorkbenchPetCatalogResponse> {
    return this.read("/v1/pets", WorkbenchPetCatalogResponseSchema, options);
  }

  public async downloadWorkbenchPet(
    petId: string,
    options: MutationOptions = {},
  ): Promise<WorkbenchPetDownloadResponse> {
    return this.mutation(
      "/v1/pets/downloads",
      { petId },
      WorkbenchPetDownloadResponseSchema,
      options,
    );
  }

  public async updateGlobalSettings(
    settings: AgentGlobalSettings,
    options: MutationOptions = {},
  ): Promise<AgentGlobalSettingsResponse> {
    return this.mutation(
      "/v1/settings",
      settings,
      AgentGlobalSettingsResponseSchema,
      options,
      "PUT",
    );
  }

  public subscribeEvents(options: SubscribeAgentEventsOptions): () => void {
    return startAgentEventSubscription({
      ...options,
      baseUrl: this.baseUrl,
      webSocketFactory: this.webSocketFactory,
    });
  }

  protected mutation<T extends TSchema>(
    path: string,
    body: unknown,
    schema: T,
    options: MutationOptions,
    method: "DELETE" | "PATCH" | "POST" | "PUT" = "POST",
    timeoutMs = this.requestTimeouts.mutationMs,
  ): Promise<Static<T>> {
    return this.request(
      path,
      schema,
      {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey ?? createUuid(),
        },
        method,
      },
      AgentMutationErrorSchema,
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs,
      },
    );
  }

  protected read<T extends TSchema>(
    path: string,
    schema: T,
    options: ReadOptions,
    errorSchema?: TSchema,
  ): Promise<Static<T>> {
    return this.request(path, schema, {}, errorSchema, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      timeoutMs:
        options.signal === undefined ? this.requestTimeouts.readMs : this.requestTimeouts.queryMs,
    });
  }

  // 导出只消费字节流，也要复用注入的传输、401 失效通知和服务端错误映射。
  protected async fetchResponse(
    path: string,
    init: RequestInit,
    errorSchema?: TSchema,
  ): Promise<Response> {
    const response = await this.fetchImplementation(`${this.baseUrl}${path}`, {
      ...init,
      credentials: "same-origin",
      headers: { accept: "application/json", ...(init.headers as Record<string, string>) },
    });
    // 响应返回后仍使用信号，让组合信号在 fetch 等待期间保持存活，并拒绝迟到响应。
    init.signal?.throwIfAborted();
    if (!response.ok) {
      if (response.status === 401) {
        // 认证失效先通知运行时卸载敏感状态，同时保留原请求错误语义。
        for (const listener of this.unauthorizedListeners) {
          try {
            listener();
          } catch {
            // 单个页面订阅者不得改变 HTTP 错误边界。
          }
        }
      }
      throw await readHttpError(response, errorSchema, this.#projectCapacityListener);
    }
    return response;
  }

  protected async request<T extends TSchema>(
    path: string,
    schema: T,
    init: RequestInit = {},
    errorSchema?: TSchema,
    requestOptions: Readonly<{ signal?: AbortSignal; timeoutMs?: number }> = {},
  ): Promise<Static<T>> {
    // Query 取消与本地截止时间必须共同生效，避免旧响应继续下载、校验并写入缓存。
    const timeoutSignal = AbortSignal.timeout(
      requestOptions.timeoutMs ?? this.requestTimeouts.readMs,
    );
    const signal =
      requestOptions.signal === undefined
        ? timeoutSignal
        : AbortSignal.any([requestOptions.signal, timeoutSignal]);
    const response = await this.fetchResponse(path, { ...init, signal }, errorSchema);
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new CodexlyResponseError("Codexly response is not valid JSON", { cause: error });
    }
    // 正文读取同样可能等待传输；整个读取期间保留组合信号，取消后不交付旧正文。
    signal.throwIfAborted();
    // 只有通过 Protocol Schema 的 unknown 响应才能进入 React Query 与页面状态。
    if (!Value.Check(schema, body)) {
      throw new CodexlyResponseError("Codexly response does not match the protocol schema");
    }
    // 配对状态与文件访问范围相互独立。只在通过 v1 响应校验后合入入口提供的传输信息。
    if (Object.is(schema, AccessStatusResponseSchema)) {
      if (response.headers.get("x-codexly-file-access") === "remote")
        return Object.assign({}, body, { remoteFiles: true });
      if (response.headers.get("x-codexly-connections") === "1")
        return Object.assign({}, body, { serverConnections: true });
    }
    return body;
  }
}
