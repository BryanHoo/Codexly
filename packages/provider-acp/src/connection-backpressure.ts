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
        else controller.enqueue(normalizeAgentUpdate(next.value));
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// Schema 1.39 移除了回退草案，Codex 和 Claude 仍按 1.38 发消息。
// 借用游标更新让 SDK 校验会话和游标 ID，并保持通知顺序。内部标记只从原始字段推导，
// 必须覆盖普通游标自带的同名元数据，避免把它误认成回退确认。
function normalizeAgentUpdate(message: AnyMessage): AnyMessage {
  if (!("method" in message) || message.method !== "session/update" || "id" in message)
    return message;
  const { params } = message;
  if (!params || typeof params !== "object" || !("update" in params)) return message;
  const update = params.update;
  if (!update || typeof update !== "object" || !("sessionUpdate" in update)) return message;
  if (update.sessionUpdate === "session_rewound" || update.sessionUpdate === "cursor_update") {
    const caps = "capabilities" in update && update.capabilities;
    const rewind = caps && typeof caps === "object" && "rewind" in caps && caps.rewind;
    const action =
      update.sessionUpdate === "session_rewound"
        ? "confirmed"
        : rewind && typeof rewind === "object" && !Array.isArray(rewind)
          ? "available"
          : null;
    // 游标仅在连接内部消费，不向业务事件转发。
    const cursor = {
      ...update,
      sessionUpdate: "cursor_update",
      _meta: { "codexly.dev/rewind": action },
    };
    return { ...message, params: { ...params, update: cursor } };
  }
  // Codex 启用 AIR 时切换子会话协议，保留外层父会话 ID。
  if (!("subagentSessionId" in update)) return message;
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
