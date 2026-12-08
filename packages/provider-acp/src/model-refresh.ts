import { abortStartup } from "./abort-startup.js";
import { AgentModelUnavailableError } from "@codexly/core";
import type { AcpConfigOption } from "@codexly/protocol";
import type { AcpConnection } from "./connection.js";
import { acpSelectOptions } from "./session-options.js";

export function isAcpModelOption(option: AcpConfigOption) {
  return option.type === "select" && (option.category === "model" || option.id === "model");
}

export function hasAcpModel(options: readonly AcpConfigOption[], id: string, model: string) {
  const option = options.find((item) => item.id === id);
  return (
    option?.type === "select" &&
    acpSelectOptions(option.options).some(({ value }) => value === model)
  );
}

/** 本地适配器可直接更新原生会话。标准 ACP 连接通过宿主安全重连。 */
export const nativeAcpModelRefresh = new WeakMap<
  AcpConnection,
  (sessionId: string, model: string) => Promise<AcpConfigOption[] | undefined>
>();

export class AcpModelUnavailableError extends AgentModelUnavailableError {
  constructor(readonly connection: AcpConnection) {
    super();
  }
}

export async function refreshAcpOptions(
  connection: AcpConnection,
  sessionId: string,
  id: string,
  model: string,
  options: AcpConfigOption[],
  signal?: AbortSignal,
) {
  if (hasAcpModel(options, id, model)) return options;
  // Agent 可能刚推送 config_option_update。先消费在途更新，再尝试本地适配器刷新。
  await connection.drainUpdates();
  const latest = connection.readSessionState(sessionId).configOptions;
  if (hasAcpModel(latest, id, model)) return latest;
  signal?.throwIfAborted();
  const refresh = nativeAcpModelRefresh.get(connection);
  return refresh ? ((await abortStartup(refresh(sessionId, model), signal)) ?? latest) : latest;
}
