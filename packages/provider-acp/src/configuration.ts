import { routedValues } from "./native-session-routing.js";
import type { AcpConfigOption } from "@codexly/protocol";
import type { AcpConfigValues } from "@codexly/protocol";
import type { AcpConnection } from "./connection.js";
import type { AcpStoredSettings } from "./settings-store.js";
import { migrateAcpSettings } from "./migration.js";
import { acpSelectOptions } from "./session-options.js";
import type { LocalTask } from "@codexly/core";
import type { AgentTurnOptions } from "@codexly/protocol";
import type { AcpSessionInitialization } from "./session-initialization.js";
import { AcpModelUnavailableError, isAcpModelOption, refreshAcpOptions } from "./model-refresh.js";

/** 发送前完成旧选项映射，并持久化 Agent 已确认值，保证重启后继续使用本任务配置。 */
export async function configureAcpTurn(
  connection: AcpConnection,
  sessionId: string,
  options: Partial<Pick<AgentTurnOptions, "model" | "reasoningEffort">> & {
    overrides?: AcpConfigValues | undefined;
  },
  task: LocalTask,
  initialization?: AcpSessionInitialization,
  signal?: AbortSignal,
): Promise<void> {
  let current = connection.readSessionState(sessionId).configOptions;
  // 读取历史允许模型下架，发送则不能静默回落到旧供应商。
  const model = current.find(isAcpModelOption);
  if (
    connection.nativeModel &&
    !options.model &&
    !options.overrides?.[model?.id ?? "model"] &&
    (!model ||
      typeof model.currentValue !== "string" ||
      !model.currentValue.startsWith(
        connection.nativeModel.slice(0, connection.nativeModel.indexOf("/") + 1),
      ))
  ) {
    throw new Error("当前供应商的模型不可用，请重新选择模型");
  }
  // 真实会话应用宿主默认值后，显式选项在本次发送的任务锁内生效。
  if (options.overrides)
    current = await applyAcpConfig(
      connection,
      sessionId,
      current,
      options.overrides,
      undefined,
      signal,
    );
  if (options.model) {
    const modelId = current.find(isAcpModelOption)?.id ?? "model";
    current = await refreshAcpOptions(
      connection,
      sessionId,
      modelId,
      options.model,
      current,
      signal,
    );
  }
  const selected = migrateAcpSettings(
    {
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    },
    current,
  );
  if (options.model && selected.unmapped.includes("model"))
    throw new AcpModelUnavailableError(connection);
  if (selected.unmapped.length) throw new Error("ACP agent 未提供选定的思考配置");
  const confirmed = await applyAcpConfig(
    connection,
    sessionId,
    current,
    selected.values,
    undefined,
    signal,
  );
  await initialization?.saveConfiguration({ ...task, sessionId }, sessionId, confirmed);
}

/** 每次设置响应都以 agent 返回的完整列表替换旧列表，模型切换可能改变后续选项。 */
export async function applyAcpConfig(
  connection: AcpConnection,
  sessionId: string,
  initial: AcpConfigOption[],
  values: AcpConfigValues,
  invalid?: string[],
  signal?: AbortSignal,
): Promise<AcpConfigOption[]> {
  let options = initial;
  const pending = new Map(Object.entries(values));
  const modelId = options.find(isAcpModelOption)?.id ?? "model";
  const model = pending.get(modelId);
  if (!invalid && typeof model === "string") {
    options = await refreshAcpOptions(connection, sessionId, modelId, model, options, signal);
  }
  while (pending.size) {
    signal?.throwIfAborted();
    // 模型优先；其余遵循 agent 的声明顺序，不依赖 HTTP 对象键顺序。
    const option =
      options.find((item) => item.category === "model" && pending.has(item.id)) ??
      options.find((item) => pending.has(item.id));
    if (!option) {
      if (!invalid && typeof model === "string" && pending.has(modelId))
        throw new AcpModelUnavailableError(connection);
      if (!invalid) throw new Error("ACP 配置选项未公布");
      invalid.push(...pending.keys());
      break;
    }
    const value = pending.get(option.id);
    if (value === undefined) throw new Error("ACP 配置选项值缺失");
    if (
      option.type === "boolean"
        ? typeof value !== "boolean"
        : typeof value !== "string" ||
          !acpSelectOptions(option.options).some((item) => item.value === value)
    ) {
      if (!invalid && option.id === modelId && typeof model === "string")
        throw new AcpModelUnavailableError(connection);
      if (!invalid) throw new Error("ACP 配置选项值未公布");
      invalid.push(option.id);
      pending.delete(option.id);
      continue;
    }
    pending.delete(option.id);
    if (option.currentValue === value) continue;
    options = (await connection.setConfigOption(sessionId, option.id, value, signal)).configOptions;
  }
  return options;
}

/** 旧思考档位可能只在目标模型下公布：先切模型，再按新列表重新判断精确等价。 */
export async function prepareAcpDefaults(
  connection: AcpConnection,
  sessionId: string,
  initial: AcpConfigOption[],
  saved: AcpStoredSettings,
  requested?: AcpConfigValues,
  inspect = false,
  modelOverrides?: AcpConfigValues,
  signal?: AbortSignal,
) {
  let options = initial;
  // 已被原生配置覆盖的应用副本仅供恢复留档，不能重新覆盖 agent 当前值。
  const legacy = saved.legacyPolicy === "preserve" ? undefined : saved.legacy;
  if (!requested && !saved.configured && legacy) {
    const mapped = migrateAcpSettings(legacy, options);
    const model = options.find((option) => option.category === "model");
    const value = model ? mapped.values[model.id] : undefined;
    if (model && value !== undefined)
      options = await applyAcpConfig(
        connection,
        sessionId,
        options,
        { [model.id]: value },
        undefined,
        signal,
      );
  }
  const migration = legacy ? migrateAcpSettings(legacy, options) : undefined;
  const defaults =
    requested ??
    routedValues(
      connection,
      options,
      saved.configured ? saved.values : (migration?.values ?? saved.values),
    );
  const modelId = options.find(isAcpModelOption)?.id ?? "model";
  const override = modelOverrides?.[modelId];
  // 读取设置必须保留修正入口；实际保存与新会话执行仍严格拒绝过期默认值。
  const invalidDefaults: string[] = [];
  const configOptions = await applyAcpConfig(
    connection,
    sessionId,
    options,
    // 用户本次明确选择的模型优先，仍按顺序应用原有模式和其他默认值。
    typeof override === "string" ? { ...defaults, [modelId]: override } : defaults,
    inspect ? invalidDefaults : undefined,
    signal,
  );
  return { configOptions, defaults, migration, invalidDefaults };
}

/** 首发显式配置与初始化日志使用同一个已绑定原生会话。 */
export async function applyAcpInitialConfig(
  agent: AcpConnection,
  task: LocalTask & { sessionId: string },
  values: AcpConfigValues,
  initialization?: AcpSessionInitialization,
  signal?: AbortSignal,
): Promise<void> {
  const { sessionId } = task;
  await applyAcpConfig(
    agent,
    sessionId,
    agent.readSessionState(sessionId).configOptions,
    values,
    undefined,
    signal,
  );
  await initialization?.complete(task, sessionId);
}
