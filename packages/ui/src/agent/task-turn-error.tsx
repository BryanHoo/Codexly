const disconnect = "stream disconnected before completion:";

export function TaskTurnError({
  error,
  lastItem,
  disconnectedLabel,
}: Readonly<{
  error: string;
  lastItem: { type: string; role?: string; text?: string } | undefined;
  disconnectedLabel: string;
}>) {
  // 旧版 ACP 把断流原因单独写入末条助手消息。只识别这一组合，避免把用户引用的报错当成断流。
  const disconnected =
    error.startsWith(disconnect) ||
    (error === "Internal error" &&
      lastItem?.type === "message" &&
      lastItem.role === "assistant" &&
      lastItem.text?.startsWith(disconnect));
  return (
    <div
      className="rounded-surface bg-control px-3 py-2 text-label leading-5 text-danger"
      role="alert"
    >
      <p>{disconnected ? disconnectedLabel : error}</p>
    </div>
  );
}
