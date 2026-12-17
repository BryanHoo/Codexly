import type {
  AgentInstructionsTargets,
  ApplicationPreferences,
  SaveAgentInstructions,
} from "@codexly/protocol/application-preferences";
import type { ApplicationTextGenerator } from "./application-generation.js";
import type { AgentThreadMemory } from "@codexly/protocol";
import type { AcpAgentServices } from "./acp-service.js";
import type { AgentTaskScope } from "./agent-task-scope.js";
import type { HistoryCompressionResult } from "@codexly/protocol";
import type {
  AcpConfigValues,
  AcpConfigOption,
  AcpSessionState,
  AcpBackgroundTarget,
  AgentGlobalApprovalPolicy,
  AgentGlobalSettings,
  AgentEngine,
  AgentEngineProfile,
  ClaudeSettings,
  ClaudePermissionMode,
  AgentGoal,
  AgentApprovalsReviewer,
  AgentCapabilities,
  AgentAttachmentMediaType,
  AgentAttachmentKind,
  AgentBackgroundTerminalPage,
  AgentEvent,
  AgentImageMediaType,
  AgentMcpServerPage,
  ReloadAgentMcpServersRequest,
  AgentModelPage,
  AgentProviderConnectionMutationResponse,
  AgentProviderConnectionStatus,
  AgentSkillPage,
  AgentSkillReference,
  AgentTask,
  AgentQueuedSubmission,
  AgentQueuedSubmissionPage,
  AgentTaskPage,
  AgentTaskSnapshot,
  AgentTurn,
  AgentTurnOptions,
  AgentReviewTarget,
  AgentSandboxMode,
  PendingRequest,
  ResolvePendingRequestRequest,
  ConfigureCustomProviderRequest,
  ConfigureCustomProviderResponse,
  StartOfficialProviderLoginResponse,
  UploadAgentFeedbackRequest,
  UpdateAgentGoalRequest,
  Project,
  WorkbenchPetDescriptor,
  SearchOccurrencesPage,
  SearchOccurrencesQuery,
  TaskSearchPage,
  TaskSearchQuery,
} from "@codexly/protocol";

/** Provider 明确保证本次输入未提交；断线、超时或响应解析失败不得转换为此错误。 */
export class AgentTurnNotSubmittedError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentTurnNotSubmittedError";
  }
}

/** 只传递宿主确认的原因，不把进程输出、配置内容或本机路径发给客户端。 */
export class AcpStartupError extends Error {
  constructor(
    readonly reason:
      | "CODEX_HOME_MISSING"
      | "CODEX_HOME_INACCESSIBLE"
      | "CODEX_CONFIG_INVALID"
      | "ACP_COMMAND_NOT_FOUND"
      | "ACP_COMMAND_DENIED"
      | "ACP_AGENT_START_FAILED",
    cause: unknown,
  ) {
    super(reason, { cause });
  }

  static fromFailure(error: unknown): AcpStartupError | undefined {
    const failure = error instanceof AgentTurnNotSubmittedError ? error.cause : error;
    return failure instanceof AcpStartupError ? failure : undefined;
  }
}

/** Agent 刷新模型目录后仍缺少选定模型，且尚未执行 prompt。 */
export class AgentModelUnavailableError extends AgentTurnNotSubmittedError {
  constructor() {
    super("The selected model is unavailable. Select an available model or agent and try again.");
  }
}

export type WorkbenchPetAsset = Readonly<{
  content: Uint8Array;
  contentType: "image/png" | "image/webp";
  etag: string;
  size: number;
}>;

export interface WorkbenchPetProvider {
  ensurePetAsset(petId: string): Promise<WorkbenchPetDescriptor>;
  listPets(): Promise<readonly WorkbenchPetDescriptor[]>;
  openPetAsset(assetId: string): Promise<WorkbenchPetAsset | undefined>;
}

export type WorkbenchPetProviderErrorCode = "download_failed" | "invalid" | "not_found";

export class WorkbenchPetProviderError extends Error {
  public constructor(
    public readonly code: WorkbenchPetProviderErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkbenchPetProviderError";
  }
}

export type AgentRuntimeDefaultSettings = Readonly<{
  modelContextWindow?: number | null;
  fastMode?: boolean;
  approvalPolicy?: AgentGlobalApprovalPolicy;
  approvalsReviewer?: AgentApprovalsReviewer;
  model?: string;
  reasoningEffort?: string;
  sandboxMode?: AgentSandboxMode;
}>;

export type { AgentTaskScope } from "./agent-task-scope.js";

export type ListAgentTasksInput = Readonly<{
  providers?: readonly AgentEngine[];
  archived?: true;
  completed?: true;
  cursor?: string;
  limit?: number;
  pinnedOnly?: true;
  searchTerm?: string;
}>;

export type ListAgentQueuedSubmissionsInput = Readonly<{
  cursor?: string;
  limit?: number;
}>;

export interface AgentProviderQueue {
  add(
    taskId: string,
    input: AgentProviderTurnInput,
    clientUserMessageId: string,
  ): Promise<AgentQueuedSubmission>;
  delete(taskId: string, queuedSubmissionId: string): Promise<boolean>;
  list(taskId: string, input?: ListAgentQueuedSubmissionsInput): Promise<AgentQueuedSubmissionPage>;
  reorder(taskId: string, queuedSubmissionIds: readonly string[]): Promise<void>;
  start(taskId: string, queuedSubmissionId?: string): Promise<AgentTurn>;
  update(
    taskId: string,
    queuedSubmissionId: string,
    input: AgentProviderTurnInput,
  ): Promise<AgentQueuedSubmission>;
}

export type StartAgentTaskOptions = Readonly<{
  engine?: AgentEngine;
  ephemeral?: boolean;
  workspacePath?: string;
}>;

export type ReadAgentTaskInput = Readonly<{
  // ACP 首屏可先返回已保存的正文，再在后台恢复会话并发布写入状态。
  checkWriteAccess?: boolean | "background" | "localOnly";
  // 后台恢复失败且已释放原适配器的任务锁后，允许路由切换到已有的备用适配器。
  recoverWriteAccess?: (
    error: unknown,
  ) => Promise<Exclude<AgentProviderTaskSnapshot["writeAccess"], "checking">>;
  cursor?: string;
  summary?: boolean;
  signal?: AbortSignal;
  // 仅用于同次快照读取：复用不受实时事件影响的准备结果，并同步交付已补齐增量的投影。
  snapshotRead?: Readonly<{
    prepare<T>(key: string, read: () => Promise<T>): Promise<T>;
    // false 表示本次快照因结构变化未被采用，调用方将重新读取。
    capture(snapshot: AgentProviderTaskSnapshot): boolean;
  }>;
}>;

export type AgentProviderTurnInput = Readonly<{
  /** 已通过应用提交记录校验的发送身份，仅由 Web 服务或桌面宿主设置。 */
  submissionKey?: string;
  /** 由应用交付层绑定的引导回执身份，不传给远端 Agent。 */
  steeringMessageId?: string;
  /** 接续来源仅由两端可信的首发交付层传入。 */
  continuationSourceTaskId?: string;
  /** 仅包含用户明确选择的 ACP 配置，真实会话发送前在任务锁内应用。 */
  acpConfigOverrides?: AcpConfigValues;
  /** 由宿主附件解析层交付的目录引用。 */
  directories?: readonly Readonly<{ name: string; path: string }>[];
  files: readonly Readonly<{
    continuationSourceTaskId?: string;
    mediaType: string;
    name: string;
    path: string;
  }>[];
  images: readonly Readonly<{
    detail: "auto" | "high" | "low" | "original";
    mediaType: AgentImageMediaType;
    path: string;
  }>[];
  // 仅供 Server 内部的结构化任务使用，浏览器协议不接受任意 Schema。
  outputSchema?: Readonly<Record<string, unknown>>;
  skills: readonly AgentSkillReference[];
  text: string;
  textAttachments: readonly Readonly<{
    continuationSourceTaskId?: string;
    name: string;
    text: string;
  }>[];
}>;

export type AgentProviderAttachment = Readonly<{
  content: Uint8Array;
  kind: AgentAttachmentKind;
  mediaType: AgentAttachmentMediaType;
  name: string;
  size: number;
}>;

type AgentEventTransportField = "provider" | "sequence" | "sessionId" | "timestamp" | "version";

export type AgentProviderEvent = AgentEvent extends infer Event
  ? Event extends AgentEvent
    ? Omit<Event, AgentEventTransportField> & { readonly provider?: string }
    : never
  : never;

export type AgentProviderEventListener = (event: AgentProviderEvent) => void;

export type AgentProviderEventSubscriptionOptions = Readonly<{
  // 临时 Task 仅供 Server 内部流程消费，默认不能进入浏览器事件流。
  includeEphemeral?: boolean;
}>;

// Provider 不包含旧本地设置；Server 仅为旧运行时合并设置，ACP 保留自身配置与身份。
export type AgentProviderTaskSnapshot = Omit<AgentTaskSnapshot, "settings">;

export type AgentFileSearchMatch = Readonly<{
  name: string;
  path: string;
  rootPath: string;
}>;

export interface AgentCancellationSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export type AgentFileSearchInput = Readonly<{
  projectId: string;
  query: string;
  roots: readonly string[];
  sessionId: string;
  signal?: AgentCancellationSignal;
}>;

export interface AgentFileSearchProvider {
  search(input: AgentFileSearchInput): Promise<Readonly<{ data: readonly AgentFileSearchMatch[] }>>;
  stop(projectId: string, sessionId: string): Promise<void>;
}

export type AgentSearchScope = Readonly<Pick<AgentTaskScope, "id" | "kind">>;

export interface AgentSearchProvider {
  searchTaskOccurrences(
    taskId: string,
    input: SearchOccurrencesQuery,
    scope: AgentSearchScope,
    signal?: AgentCancellationSignal,
    // 全局候选只需要首个锚点，精确匹配列表使用默认页大小。
    limit?: 1 | 30,
  ): Promise<SearchOccurrencesPage>;
  searchTasks(
    input: TaskSearchQuery,
    scopes: readonly AgentSearchScope[],
    signal?: AgentCancellationSignal,
  ): Promise<TaskSearchPage>;
}

export type ResolvePendingRequestInput = Readonly<
  ResolvePendingRequestRequest & { requestId: string }
>;

export type PendingRequestResolutionErrorCode = "expired" | "mismatch" | "not_found" | "resolved";
export type AgentTaskUnsubscribeStatus = "busy" | "notLoaded" | "notSubscribed" | "unsubscribed";

export class PendingRequestResolutionError extends Error {
  public constructor(
    public readonly code: PendingRequestResolutionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PendingRequestResolutionError";
  }
}

// Core 只声明 Provider 无关能力，具体 RPC、传输顺序与进程生命周期留在外层。
export interface AgentProvider {
  /** ACP 原始会话配置；所有变更仍需由任务所属 agent 校验。 */
  readSessionConfiguration?(taskId: string): Promise<AcpConfigOption[]>;
  /** 原始配置与可用命令以同一 ACP 会话为准；加载失败不得返回伪造空状态。 */
  cancelBackground?(taskId: string, target: AcpBackgroundTarget): Promise<void>;
  rewindLastTurn?(taskId: string, expectedTurnId: string): Promise<void>;
  readSessionState?(taskId: string): Promise<AcpSessionState>;
  setSessionConfiguration?(
    taskId: string,
    configId: string,
    value: string | boolean,
  ): Promise<AcpConfigOption[]>;
  /** 仅读取当前会话所选记忆版本，不恢复会话或读取全局记忆文件。 */
  readThreadMemory?(taskId: string): Promise<AgentThreadMemory>;
  /** 切换存活会话权限并等待原生确认；无会话时只更新下次运行的任务状态。 */
  updateTaskPermissionMode?(taskId: string, mode: ClaudePermissionMode): Promise<void>;
  readTaskMetadata?(taskId: string): Promise<AgentTask | undefined>;
  readonly queue?: AgentProviderQueue;
  /** 按应用任务身份查询归档状态；不存在、作用域不符或无法确认时返回 undefined，禁止扫描列表。 */
  isTaskArchived(taskId: string): Promise<boolean | undefined>;
  archiveTask(taskId: string): Promise<void>;
  compactTask(taskId: string, options?: AgentTurnOptions): Promise<void>;
  deleteTask(taskId: string): Promise<void>;
  forkTask(
    taskId: string,
    lastTurnId?: string,
    lastItemId?: string,
    idempotencyKey?: string,
  ): Promise<AgentTask>;
  getCapabilities(engine?: AgentEngine): Promise<AgentCapabilities>;
  clearGoal(taskId: string): Promise<void>;
  listModels(engine?: AgentEngine): Promise<AgentModelPage>;
  listMcpServers(taskId: string): Promise<AgentMcpServerPage>;
  listBackgroundTerminals(taskId: string): Promise<AgentBackgroundTerminalPage>;
  listSkills(engine?: AgentEngine): Promise<AgentSkillPage>;
  listTasks(input?: ListAgentTasksInput): Promise<AgentTaskPage>;
  pinTask(taskId: string, pinned: boolean): Promise<AgentTask>;
  readSandboxMode(): Promise<AgentSandboxMode>;
  readGoal(taskId: string): Promise<AgentGoal | null>;
  // 状态变更须同步交付通知；同步补齐实时文本后可调用 snapshotRead.capture，结构变化仍须校验。
  readTask(
    taskId: string,
    input?: ReadAgentTaskInput,
  ): Promise<AgentProviderTaskSnapshot | undefined>;
  // 附件二进制只通过已验证的 Task 作用域读取，不进入统一 Snapshot。
  readTaskAttachment(
    taskId: string,
    attachmentId: string,
  ): Promise<AgentProviderAttachment | undefined>;
  reloadMcpServers(
    taskId: string,
    action?: ReloadAgentMcpServersRequest["action"],
  ): Promise<AgentMcpServerPage>;
  renameTask(taskId: string, title: string): Promise<void>;
  resolvePendingRequest(input: ResolvePendingRequestInput): Promise<PendingRequest>;
  startReview(taskId: string, target: AgentReviewTarget): Promise<AgentTurn>;
  /** 使用当前 ACP 会话配置发送；缺少端口时调用方必须拒绝，不能回落旧设置映射。 */
  startConfiguredTurn?(
    taskId: string,
    input: AgentProviderTurnInput,
    initialConfig?: AcpConfigValues,
    signal?: AbortSignal,
  ): Promise<AgentTurn>;
  stopSubmission?(key: string): Promise<void>;
  startTask(options?: StartAgentTaskOptions): Promise<AgentTask>;
  startTurn(
    taskId: string,
    input: AgentProviderTurnInput,
    options: AgentTurnOptions,
  ): Promise<AgentTurn>;
  unarchiveTask(taskId: string): Promise<AgentTask>;
  steerTurn(taskId: string, turnId: string, input: AgentProviderTurnInput): Promise<void>;
  stopSession?(taskId: string, backgroundTaskId?: string): Promise<void>;
  interruptTurn(taskId: string, turnId: string): Promise<void>;
  updateTurnApprovalsReviewer(
    taskId: string,
    turnId: string,
    reviewer: AgentApprovalsReviewer,
  ): Promise<"applied" | "targetUnavailable">;
  subscribeEvents(
    listener: AgentProviderEventListener,
    options?: AgentProviderEventSubscriptionOptions,
  ): () => void;
  terminateBackgroundTerminal(taskId: string, terminalId: string): Promise<boolean>;
  unsubscribeTask(taskId: string): Promise<AgentTaskUnsubscribeStatus>;
  uploadFeedback(taskId: string, input: UploadAgentFeedbackRequest): Promise<void>;
  updateGoal(taskId: string, input: UpdateAgentGoalRequest): Promise<AgentGoal>;
}

// 回退目录按需读取，避免自定义 API 成功时提前查询 CLI 或数据库。
export type AgentModelCatalogFallback =
  AgentModelPage | (() => Promise<AgentModelPage | undefined>);

// Runtime 负责全局资源和订阅，Project Adapter 只暴露已校验的项目作用域能力。
export interface AgentRuntimeProvider {
  readonly acpAgents?: AcpAgentServices;
  readonly commandOutput?: {
    read(
      projectId: string,
      taskId: string,
      id: string,
      cursor: number,
      signal: AbortSignal,
    ): Promise<{ text: string; cursor: number; done: boolean } | undefined>;
  };
  getAgentInstructionsTargets?(): Promise<AgentInstructionsTargets>;
  saveAgentInstructions?(input: SaveAgentInstructions): Promise<ApplicationPreferences>;
  /** 通用 ACP 临时文本生成；交付层负责授权，Core 负责偏好和结果校验。 */
  generateText?: ApplicationTextGenerator;
  /** 仅保存至宿主提供的全新临时 ZIP 路径，不上传反馈或接受浏览器文件路径。 */
  readGenerationDefaults?(
    stored: Pick<AgentGlobalSettings, "defaultAgent" | "defaultModel"> | undefined,
  ): Promise<{ defaultAgent: AgentEngine; defaultModel: string }>;
  // 辅助生成可跨引擎，任务的持久执行身份保持独立。
  setTaskTitleGenerator?(generate: TaskTitleGenerator): void;
  generateTaskTitle?(
    cwd: string,
    text: string,
    model: string,
    signal: AbortSignal,
    instructions?: string,
  ): Promise<string>;
  readonly engines?: Partial<Record<AgentEngine, AgentEngineService>>;
  readonly historyStorage?: { compress(): Promise<HistoryCompressionResult> };
  readonly fileSearch?: AgentFileSearchProvider;
  readonly search?: AgentSearchProvider;
  cancelProviderLogin(loginId: string): Promise<AgentProviderConnectionMutationResponse>;
  configureCustomProvider(
    input: ConfigureCustomProviderRequest,
    fallbackModels?: AgentModelCatalogFallback,
  ): Promise<ConfigureCustomProviderResponse>;
  forProject(project: Project): AgentProvider;
  forTemporary(rootPath: string): AgentProvider;
  getCapabilities(): Promise<AgentCapabilities>;
  listModels(): Promise<AgentModelPage>;
  logoutProvider(): Promise<AgentProviderConnectionMutationResponse>;
  readDefaultSettings(): Promise<AgentRuntimeDefaultSettings>;
  updateDefaultSettings(settings: AgentRuntimeDefaultSettings): Promise<void>;
  readProviderConnection(): Promise<AgentProviderConnectionStatus>;
  releaseProject(projectId: string, expectedProvider?: AgentProvider): Promise<void>;
  startOfficialProviderLogin(): Promise<StartOfficialProviderLoginResponse>;
}

export interface AgentEngineService {
  generateTaskTitle?(
    cwd: string,
    text: string,
    model: string,
    signal: AbortSignal,
    instructions?: string,
  ): Promise<string>;
  generateCommitMessage?(prompt: string, model: string, instructions?: string): Promise<string>;
  readSettings(): Promise<ClaudeSettings>;
  writeSettings(settings: ClaudeSettings): Promise<ClaudeSettings>;
  inspect(scope?: AgentTaskScope): Promise<AgentEngineProfile>;
  configure(input: ConfigureCustomProviderRequest): Promise<ConfigureCustomProviderResponse>;
  disconnect(): Promise<AgentProviderConnectionMutationResponse>;
}

export type TaskTitleGenerator = (
  cwd: string,
  text: string,
  signal: AbortSignal,
) => Promise<string>;
