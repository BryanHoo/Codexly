import { SaveAgentInstructionsSchema } from "@codexly/protocol/application-preferences";
import { withAcpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import type { AcpQueue } from "./queue.js";
import type { AcpTaskSubscriptions } from "./task-subscriptions.js";
import type { AgentTaskScope } from "@codexly/core";
import { TaskAttachmentNotFoundError } from "@codexly/core/task-attachments";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { ApplicationGenerationRequestSchema } from "@codexly/protocol/application-generation";
import { ApplicationPreferencesSchema } from "@codexly/protocol/application-preferences";
import {
  AcpConfigValuesSchema,
  AcpBackgroundTargetSchema,
  AcpAgentRegistrationSchema,
  AcpAuthenticateRequestSchema,
  AcpAuthElicitationRequestSchema,
  AcpConfigPreviewRequestSchema,
  AgentEngineSchema,
  AcpDefaultsRequestSchema,
  AcpSessionConfigRequestSchema,
  AcpProviderConfigSchema,
  AgentTurnOptionsSchema,
  AgentImageMediaTypeSchema,
  AgentSkillReferenceSchema,
  ResolvePendingRequestRequestSchema,
  ReorderAgentQueuedSubmissionsRequestSchema,
  PinAgentTaskRequestSchema,
  ForkAgentTaskRequestSchema,
  RenameAgentTaskRequestSchema,
  SearchOccurrencesQuerySchema,
} from "@codexly/protocol";
import {
  readTaskWithCheckpoint,
  generateApplicationText,
  AgentTurnNotSubmittedError,
  type AgentProvider,
  type AgentProviderTaskSnapshot,
} from "@codexly/core";
import type { AcpRuntime } from "./runtime.js";
import { CODEFREE_ENGINE } from "./codefree-authorization.js";
import { dispatchSettingsCache } from "./startup-config-runtime.js";
export const ACP_HOST_RESPONSE_SENT = Symbol("acpHostResponseSent");

const Scope = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    kind: Type.Union([Type.Literal("project"), Type.Literal("temporary")]),
    rootPath: Type.String({ minLength: 1 }),
    runtimeWorkspaceRoots: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 32 }),
  },
  { additionalProperties: false },
);
const ApplicationGeneration = Type.Object(
  { preferences: ApplicationPreferencesSchema, request: ApplicationGenerationRequestSchema },
  { additionalProperties: false },
);

const Input = Type.Object(
  {
    text: Type.String(),
    skills: Type.Array(AgentSkillReferenceSchema),
    files: Type.Array(
      Type.Object({ path: Type.String(), name: Type.String(), mediaType: Type.String() }),
    ),
    images: Type.Array(
      Type.Object({
        path: Type.String(),
        mediaType: AgentImageMediaTypeSchema,
        detail: Type.Union([
          Type.Literal("auto"),
          Type.Literal("high"),
          Type.Literal("low"),
          Type.Literal("original"),
        ]),
      }),
    ),
    textAttachments: Type.Array(Type.Object({ name: Type.String(), text: Type.String() })),
  },
  { additionalProperties: false },
);
export function hostRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid host object");
  return value as Record<string, unknown>;
}
function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value) throw new Error("Invalid host string");
  return value;
}
/** 方法白名单保持在应用交付层；禁止把 IPC 方法名映射为任意对象成员调用。 */
export async function dispatchAcpHost(
  runtime: AcpRuntime,
  message: Record<string, unknown>,
  subscribe: (provider: AgentProvider, scope: AgentTaskScope) => void,
  signal: AbortSignal,
  sendSnapshot: (snapshot: AgentProviderTaskSnapshot, projectId: string) => void,
  queue: AcpQueue,
  subscriptions?: AcpTaskSubscriptions,
): Promise<unknown> {
  const params = hostRecord(message["params"] ?? {}),
    method = text(message, "method");
  if (method === "agents.list")
    return params["refresh"] === true
      ? runtime.catalog.refresh()
      : runtime.catalog.list(params["cached"] !== true);
  if (method === "agents.progress") return runtime.catalog.progress();
  if (method === "agents.install" || method === "agents.update" || method === "agents.remove") {
    if (!Value.Check(AgentEngineSchema, params["engine"])) throw new Error("Invalid engine");
    const engine = params["engine"];
    if (method === "agents.install") await runtime.catalog.install(engine);
    else if (method === "agents.update") await runtime.catalog.update(engine);
    else await runtime.catalog.remove(engine);
    return runtime.catalog.list(false);
  }
  if (method === "agents.configure") {
    if (!Value.Check(AcpAgentRegistrationSchema, params["registration"]))
      throw new Error("Invalid Agent configuration");
    await runtime.catalog.configure(params["registration"]);
    return runtime.catalog.list(false);
  }
  if (method === "application.instructions.targets") return runtime.getAgentInstructionsTargets();
  if (method === "application.instructions.save") {
    if (!Value.Check(SaveAgentInstructionsSchema, params))
      throw new Error("Invalid global instructions");
    return runtime.saveAgentInstructions(params);
  }
  if (method === "application.generate") {
    if (!Value.Check(Scope, message["scope"]) || !Value.Check(ApplicationGeneration, params))
      throw new Error("Invalid application generation parameters");
    // 独立辅助会话不进入任务订阅和目录；工作目录只消费原生已授权的 scope。
    return generateApplicationText(
      params.preferences,
      message["scope"].rootPath,
      params.request,
      signal,
      (engine, cwd, prompt, model, stop) => runtime.generateText(engine, cwd, prompt, model, stop),
    );
  }
  if (
    method.startsWith("agent.") ||
    method.startsWith("settings.") ||
    method.startsWith("providers.") ||
    method === "catalog.import"
  ) {
    if (!Value.Check(AgentEngineSchema, params["engine"])) throw new Error("Invalid engine");
    const engine = params["engine"],
      service = runtime.agents[engine];
    if (!service) throw new Error("Agent unavailable");
    switch (method) {
      case "agent.quota":
        return service.readQuota(signal);
      case "agent.inspect":
        return service.inspect();
      case "agent.authenticate": {
        const { engine: _engine, ...input } = params;
        if (!Value.Check(AcpAuthenticateRequestSchema, input))
          throw new Error("Invalid authentication request");
        return service.authenticate(input.methodId, signal, input.credentials, input.attemptId);
      }
      case "agent.authElicitation": {
        const input = params["input"];
        if (!Value.Check(AcpAuthElicitationRequestSchema, input))
          throw new Error("Invalid authentication elicitation");
        return service.authElicitation(input);
      }
      case "settings.snapshot.read":
      case "settings.snapshot.refresh":
      case "settings.cache.read":
      case "settings.cache.refresh": {
        if (Object.keys(params).length !== 1) throw new Error("Invalid ACP cache parameters");
        return dispatchSettingsCache(runtime.agents.startupConfig, method, engine, signal);
      }
      case "settings.preview": {
        if (
          Object.keys(params).some(
            (key) => !["engine", "values", "change", "includeCommands"].includes(key),
          )
        )
          throw new Error("Invalid preview parameters");
        if (!Value.Check(Scope, message["scope"])) throw new Error("Invalid preview scope");
        const input = {
          values: params["values"],
          ...(params["change"] === undefined ? {} : { change: params["change"] }),
          ...(params["includeCommands"] === undefined
            ? {}
            : { includeCommands: params["includeCommands"] }),
        };
        if (!Value.Check(AcpConfigPreviewRequestSchema, input))
          throw new Error("Invalid preview input");
        signal.throwIfAborted();
        const scope = message["scope"];
        return engine === CODEFREE_ENGINE
          ? service.previewConfig(scope.rootPath, input, signal, scope)
          : service.previewConfig(scope.rootPath, input, signal);
      }
      case "settings.read":
        return service.readDefaults();
      case "settings.write": {
        const input = { values: params["values"] };
        if (!Value.Check(AcpDefaultsRequestSchema, input)) throw new Error("Invalid defaults");
        return service.updateDefaults(input.values);
      }
      case "settings.config.write": {
        const input = { configId: params["configId"], value: params["value"] };
        if (!Value.Check(AcpSessionConfigRequestSchema, input))
          throw new Error("Invalid default config");
        return service.setDefaultConfig(input.configId, input.value);
      }
      case "providers.list":
        return service.providers.list();
      case "providers.set":
        if (!Value.Check(AcpProviderConfigSchema, params["config"]))
          throw new Error("Invalid provider");
        return service.providers.configure(params["config"]);
      case "providers.disable":
        return service.providers.disable(text(params, "providerId"));
      case "catalog.import":
        return runtime.importCatalog(engine, signal);
      default:
        throw new Error("Unknown ACP host method");
    }
  }
  if (!Value.Check(Scope, message["scope"])) throw new Error("Invalid host scope");
  if (method === "attachment.export") {
    const id = text(params, "taskId"),
      scope = message["scope"];
    const task = await runtime.store.catalog("task.read", { id });
    if (!task || task.projectId !== (scope.kind === "temporary" ? null : scope.id))
      throw new Error("Task not found");
    // 附件导出不建立项目运行时，避免工作树任务 cwd 与已打开项目根产生作用域冲突。
    const attachment = text(params, "attachmentId");
    try {
      return await queue.exportAttachment(scope.id, id, attachment);
    } catch (error) {
      if (!(error instanceof TaskAttachmentNotFoundError) || attachment.startsWith("queue-"))
        throw error;
      return runtime.exportCachedTaskAttachment(id, attachment);
    }
  }
  if (method === "search.occurrences") {
    if (
      !Value.Check(SearchOccurrencesQuerySchema, params["input"]) ||
      (params["limit"] !== 1 && params["limit"] !== 30) ||
      Object.keys(params).some((key) => !["taskId", "input", "limit"].includes(key))
    )
      throw new Error("Invalid ACP search input");
    const scope = message["scope"];
    // 搜索只返回有界摘要；由共享目录核对任务归属，不创建项目订阅或改变当前项目根。
    return runtime.search.searchTaskOccurrences(
      text(params, "taskId"),
      params["input"],
      scope,
      signal,
      params["limit"],
    );
  }
  const scope = message["scope"],
    provider = runtime.forScope(scope);
  subscribe(provider, scope);
  if (method === "task.start") {
    if (!Value.Check(AgentEngineSchema, params["engine"])) throw new Error("Invalid engine");
    return provider.startTask({ engine: params["engine"] });
  }
  const id = text(params, "taskId");
  switch (method) {
    case "task.retain":
    case "task.release": {
      const lease = text(params, "leaseId");
      if (
        !subscriptions ||
        lease.length > 128 ||
        !lease.trim() ||
        Object.keys(params).some((key) => key !== "taskId" && key !== "leaseId")
      )
        throw new Error("Invalid task subscription");
      return method === "task.retain"
        ? subscriptions.retain(provider, scope.id, id, lease)
        : subscriptions.release(scope.id, id, lease);
    }
    case "prompt.start": {
      if (!Value.Check(Input, params["input"]) || Object.hasOwn(params, "options"))
        throw new Error("Invalid configured ACP prompt");
      signal.throwIfAborted();
      if (!provider.startConfiguredTurn)
        throw new AgentTurnNotSubmittedError("ACP 配置会话执行端口不可用");
      const key = params["idempotencyKey"];
      const continuation = params["continuationSourceTaskId"];
      const overrides = params["configOverrides"];
      if (overrides !== undefined && !Value.Check(AcpConfigValuesSchema, overrides))
        throw new AgentTurnNotSubmittedError("无效的 ACP 回合配置");
      if (
        continuation !== undefined &&
        (typeof continuation !== "string" ||
          !continuation.trim() ||
          continuation.length > 256 ||
          (params["initialConfig"] === undefined && overrides === undefined))
      )
        throw new AgentTurnNotSubmittedError("无效的接续任务首发请求");
      const input = {
        ...params["input"],
        ...(typeof key === "string" && key.length <= 128 && key.trim()
          ? { submissionKey: key }
          : {}),
        ...(typeof continuation === "string" ? { continuationSourceTaskId: continuation } : {}),
        ...(overrides === undefined ? {} : { acpConfigOverrides: overrides }),
      };
      if (params["initialConfig"] !== undefined) {
        if (!Value.Check(AcpConfigValuesSchema, params["initialConfig"]))
          throw new Error("Invalid initial config");
        return provider.startConfiguredTurn(id, input, params["initialConfig"]);
      }
      return provider.startConfiguredTurn(id, input);
    }
    case "queue.add": {
      if (!Value.Check(Input, params["input"])) throw new Error("Invalid queue input");
      const queuedSubmission = await queue.add(
        provider,
        scope.id,
        id,
        params["input"],
        text(params, "clientUserMessageId"),
      );
      await queue.resume(provider, scope.id, id).catch(() => {
        process.stderr.write("ACP_QUEUE_DISPATCH_FAILED\n");
      });
      return { queuedSubmission, queue: { data: await queue.list(provider, scope.id, id) } };
    }
    case "queue.list":
      return { data: await queue.list(provider, scope.id, id) };
    case "queue.update": {
      if (
        !Value.Check(Input, params["input"]) ||
        (params["status"] !== "queued" && params["status"] !== "editing")
      )
        throw new Error("Invalid queue update");
      const queuedSubmission = await queue.update(
        provider,
        scope.id,
        id,
        text(params, "queuedSubmissionId"),
        params["input"],
        params["status"],
      );
      return { queuedSubmission, queue: { data: await queue.list(provider, scope.id, id) } };
    }
    case "queue.reorder": {
      const input = { queuedSubmissionIds: params["queuedSubmissionIds"] };
      if (!Value.Check(ReorderAgentQueuedSubmissionsRequestSchema, input))
        throw new Error("Invalid queue order");
      await queue.reorder(provider, scope.id, id, input.queuedSubmissionIds);
      return { status: "reordered", queue: { data: await queue.list(provider, scope.id, id) } };
    }
    case "queue.start": {
      const turn = await queue.start(
        provider,
        scope.id,
        id,
        typeof params["queuedSubmissionId"] === "string" ? params["queuedSubmissionId"] : undefined,
      );
      return {
        taskId: id,
        turn,
        queue: { data: await queue.list(provider, scope.id, id) },
      };
    }
    case "queue.delete": {
      const deleted = await queue.delete(
        provider,
        scope.id,
        id,
        text(params, "queuedSubmissionId"),
      );
      return {
        deleted,
        queue: { data: await queue.list(provider, scope.id, id) },
      };
    }
    case "queue.move": {
      const offset = params["offset"];
      if (offset !== -1 && offset !== 1) throw new Error("Invalid queue move");
      return {
        moved: await queue.move(provider, scope.id, id, text(params, "queuedSubmissionId"), offset),
        queue: { data: await queue.list(provider, scope.id, id) },
      };
    }
    case "request.resolve": {
      const { requestId, ...input } = params;
      if (
        typeof requestId !== "string" ||
        !requestId ||
        !Value.Check(ResolvePendingRequestRequestSchema, input) ||
        input.projectId !== scope.id
      )
        throw new Error("Invalid approval resolution");
      // 原始 optionId 与完整身份交给共享权限代理校验，不在桌面推断授权范围。
      signal.throwIfAborted();
      return provider.resolvePendingRequest({ ...input, requestId });
    }
    case "turn.start":
      if (
        !Value.Check(Input, params["input"]) ||
        !Value.Check(AgentTurnOptionsSchema, params["options"])
      )
        throw new Error("Invalid turn input");
      signal.throwIfAborted();
      return provider.startTurn(id, params["input"], params["options"]);
    case "task.read": {
      const result = await readTaskWithCheckpoint(
        provider,
        id,
        {
          signal,
          checkWriteAccess: typeof params["cursor"] !== "string" && "background",
          ...(typeof params["cursor"] === "string" ? { cursor: params["cursor"] } : {}),
          ...(typeof params["summary"] === "boolean" ? { summary: params["summary"] } : {}),
        },
        (snapshot) => {
          // 响应与事件进入同一个 stdout 顺序队列，原生侧才能捕获准确的事件序号。
          sendSnapshot(snapshot, scope.id);
        },
      );
      return result === undefined ? undefined : ACP_HOST_RESPONSE_SENT;
    }
    case "task.fork": {
      const { taskId: _task, idempotencyKey, ...input } = params;
      if (
        typeof idempotencyKey !== "string" ||
        !idempotencyKey.trim() ||
        idempotencyKey.length > 128 ||
        !Value.Check(ForkAgentTaskRequestSchema, input)
      )
        throw new Error("Invalid task fork");
      // 按来源任务路由，分支 ID 和工作目录由共享 Provider 确定。
      return {
        task: await provider.forkTask(id, input.lastTurnId, input.lastItemId, idempotencyKey),
      };
    }
    case "task.pin": {
      const { taskId: _task, ...input } = params;
      if (!Value.Check(PinAgentTaskRequestSchema, input)) throw new Error("Invalid task pin");
      return provider.pinTask(id, input.pinned);
    }
    case "task.rename": {
      const { taskId: _task, ...input } = params;
      if (!Value.Check(RenameAgentTaskRequestSchema, input)) throw new Error("Invalid task title");
      return provider.renameTask(id, input.title);
    }
    case "task.archive":
      if (Object.keys(params).some((key) => key !== "taskId"))
        throw new Error("Invalid task archive");
      return provider.archiveTask(id);
    case "task.unarchive":
      if (Object.keys(params).some((key) => key !== "taskId"))
        throw new Error("Invalid task unarchive");
      return provider.unarchiveTask(id);
    case "task.delete":
      if (Object.keys(params).some((key) => key !== "taskId"))
        throw new Error("Invalid task delete");
      return provider.deleteTask(id);
    case "session.config.read":
      return provider.readSessionConfiguration?.(id);
    case "session.state.read":
      if (!provider.readSessionState) throw new Error("Unsupported ACP session state");
      signal.throwIfAborted();
      return provider.readSessionState(id);
    case "session.background.cancel": {
      const target = params["target"];
      if (!Value.Check(AcpBackgroundTargetSchema, target))
        throw new Error("Invalid ACP background target");
      if (!provider.cancelBackground) throw new Error("ACP background cancellation is unavailable");
      await provider.cancelBackground(id, target);
      return {};
    }
    case "session.config.write": {
      const value = params["value"];
      if (typeof value !== "boolean" && typeof value !== "string")
        throw new Error("Invalid config value");
      if (!provider.setSessionConfiguration) throw new Error("Unsupported session config");
      return provider.setSessionConfiguration(id, text(params, "configId"), value);
    }
    case "turn.interrupt":
      return provider.interruptTurn(id, text(params, "turnId"));
    case "turn.steer": {
      const turnId = text(params, "turnId");
      signal.throwIfAborted();
      if (typeof params["queuedSubmissionId"] === "string") {
        // 使用持久队列中已授权的附件与正文，受理后由队列事务移除原条目。
        await queue.start(provider, scope.id, id, text(params, "queuedSubmissionId"), turnId);
      } else {
        if (!Value.Check(Input, params["input"])) throw new Error("Invalid ACP steer input");
        const input = withAcpSteeringMessageId(params["input"], turnId, params["idempotencyKey"]);
        await provider.steerTurn(id, turnId, input);
      }
      return { status: "accepted", taskId: id, turnId };
    }
    default:
      throw new Error("Unknown ACP host method");
  }
}
