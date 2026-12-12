import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";

// SDK 2.14 会剥离尚未进入其 Schema 的游标能力。只保留对象形态的声明，覆盖外部同名标记。
function preserveRewind(message: AnyMessage) {
  if (!("method" in message) || message.method !== "session/update") return;
  const params = message.params as
    { update?: { sessionUpdate?: string; capabilities?: Record<string, unknown> } } | undefined;
  const update = params?.update;
  if (update?.sessionUpdate !== "cursor_update") return;
  const caps = update.capabilities;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return;
  const rewind = caps["rewind"];
  caps["_meta"] = {
    ...(caps["_meta"] as object),
    "codexly/rewind": !!rewind && typeof rewind === "object" && !Array.isArray(rewind),
  };
}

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
        else {
          preserveRewind(next.value);
          controller.enqueue(next.value);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
