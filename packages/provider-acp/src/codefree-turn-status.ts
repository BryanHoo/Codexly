import type { CodefreeServer } from "./codefree-server.js";

const QUIET_MS = 30_000;
const CONTROL_TIMEOUT_MS = 3_000;
export const missingCodefreeTerminal = Symbol("CodeFree O 会话已空闲");

export interface CodefreeTurnState {
  cancel: AbortController;
  admitted: boolean;
}

/** 按 UTF-8 完整行解码；流被取消后由异步迭代器释放读取锁。 */
export async function* codefreeEventLines(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) yield line;
  }
}

/** 回合无进展时才查询本地 Serve。心跳和其他会话的消息不会延后检查。 */
export function watchCodefreeTurnStatus(
  server: CodefreeServer,
  cwd: string,
  sessionId: string,
  stream: AbortController,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastActivity = 0;
  const check = async () => {
    const observed = lastActivity;
    const status = await server
      .json<Record<string, { type: string }>>(
        "/session/status",
        cwd,
        undefined,
        AbortSignal.any([stream.signal, AbortSignal.timeout(CONTROL_TIMEOUT_MS)]),
      )
      .catch(() => undefined);
    if (stream.signal.aborted) return;
    // 原生状态表只保留非空闲会话。查询期间若已有新事件，继续让事件流决定终态。
    if (
      observed === lastActivity &&
      status &&
      typeof status === "object" &&
      !Array.isArray(status) &&
      (!Object.hasOwn(status, sessionId) || status[sessionId]?.type === "idle")
    ) {
      stream.abort(missingCodefreeTerminal);
    } else if (observed === lastActivity) {
      schedule();
    }
  };
  const schedule = () => {
    timer = setTimeout(() => void check(), QUIET_MS).unref();
  };
  stream.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
    },
    { once: true },
  );
  return () => {
    if (stream.signal.aborted) return;
    lastActivity++;
    if (timer) timer.refresh();
    else schedule();
  };
}

/** 请求有界且单次发送，防止重复停止在下一回合受理后才抵达原生服务。 */
export function abortCodefreeTurn(server: CodefreeServer, cwd: string, path: string) {
  return server
    .json<unknown>(path + "/abort", cwd, {}, AbortSignal.timeout(CONTROL_TIMEOUT_MS))
    .then((result) => result === true)
    .catch(() => false);
}
