import * as acp from "@agentclientprotocol/sdk/unstable";

const CANCEL_GRACE_MS = 5_000;

export interface ActivePrompt {
  abandoned: PromiseWithResolvers<{ stopReason: "cancelled" }>;
  foregroundActive: boolean;
}

export interface PendingCancellation {
  sent: boolean;
  timedOut: boolean;
  write: Promise<void>;
  finish(): void;
}

/** 本地回合可先结束，原始请求收敛前继续隔离该会话。 */
export function cancelAcpPrompt(
  sessionId: string,
  cancellations: Map<string, PendingCancellation>,
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  transport: acp.ClientConnection,
  onTimeout: () => void,
): Promise<void> {
  const existing = cancellations.get(sessionId);
  if (existing) return existing.write;
  if (!activePrompts.has(sessionId)) return Promise.resolve();
  const finished = Promise.withResolvers<undefined>();
  // 本地按用户意图结算中断，不能因此在旧 Agent 仍可能运行时重用同一会话。
  const timeout = () => {
    if (cancellation.timedOut) return;
    cancellation.timedOut = true;
    clearTimeout(timer);
    const active = activePrompts.get(sessionId);
    active?.abandoned.resolve({ stopReason: "cancelled" });
    finished.resolve(undefined);
    onTimeout();
  };
  const timer = setTimeout(timeout, CANCEL_GRACE_MS);
  timer.unref();
  const cancellation: PendingCancellation = {
    sent: false,
    timedOut: false,
    write: finished.promise,
    finish: () => {
      clearTimeout(timer);
      if (cancellations.get(sessionId) === cancellation) cancellations.delete(sessionId);
      finished.resolve(undefined);
    },
  };
  cancellations.set(sessionId, cancellation);
  cancellation.write = Promise.race([
    transport.agent.notify(acp.methods.agent.session.cancel, { sessionId }).then(() => {
      cancellation.sent = true;
      if (!activePrompts.has(sessionId)) cancellation.finish();
    }, timeout),
    finished.promise,
  ]);
  return cancellation.write;
}

/** 已经消失的会话无需再次清理。后台删除使用有限的传输等待。 */
export async function removeAcpSession(
  transport: acp.ClientConnection,
  sessionId: string,
  action: "close" | "delete",
): Promise<void> {
  try {
    if (action === "close")
      await transport.agent.request(acp.methods.agent.session.close, { sessionId });
    else
      await transport.agent.request(
        acp.methods.agent.session.delete,
        { sessionId },
        {
          cancellationSignal: AbortSignal.timeout(CANCEL_GRACE_MS),
          stopWaitingOnCancel: true,
        },
      );
  } catch (error) {
    if (!(error instanceof acp.RequestError) || error.code !== -32002) throw error;
  }
}
