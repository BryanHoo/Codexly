import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";

export function backpressureAcpUpdates(
  readable: ReadableStream<AnyMessage>,
  drainUpdates: () => Promise<void>,
): ReadableStream<AnyMessage> {
  const reader = readable.getReader();
  // 文件投影形成背压；不让 SDK 持续读入整份历史而堆积异步回调。
  return new ReadableStream<AnyMessage>(
    {
      async pull(controller) {
        await drainUpdates();
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(normalizeAirSubagent(next.value));
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// Codex 在启用 AIR 目标扩展时也会切换子会话协议。只转换这两种通知，
// 保留外层父会话 ID，让 SDK 继续校验参数并按原顺序处理历史与实时事件。
function normalizeAirSubagent(message: AnyMessage): AnyMessage {
  if (!("method" in message) || message.method !== "session/update" || "id" in message)
    return message;
  const { params } = message;
  if (!params || typeof params !== "object" || !("update" in params)) return message;
  const update = params.update;
  if (!update || typeof update !== "object" || !("subagentSessionId" in update)) return message;
  const { sessionUpdate, subagentSessionId, name, task, capabilities, state } = update as Record<
    string,
    unknown
  >;
  const child = { sessionUpdate: "subagent_update", sessionId: subagentSessionId };
  if (sessionUpdate === "subagent_spawned") {
    const spawned = {
      ...child,
      title: name,
      description: task,
      capabilities,
      state: { state: "running" },
    };
    return { ...message, params: { ...params, update: spawned } };
  }
  if (sessionUpdate !== "subagent_state_update") return message;
  const status = airSubagentStatus(state);
  if (!status) return message;
  return { ...message, params: { ...params, update: { ...child, state: status } } };
}

// 终态统一进入 idle 以清理待处理审批。断连只代表无法确认当前状态。
function airSubagentStatus(state: unknown) {
  switch (state) {
    case "completed":
      return { state: "idle", stopReason: "end_turn" };
    case "failed":
      return { state: "idle", stopReason: "error" };
    case "cancelled":
      return { state: "idle", stopReason: "cancelled" };
    case "disconnected":
      return { state: "unknown" };
    default:
      return undefined;
  }
}
