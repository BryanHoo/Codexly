import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { EventSocket, WebSocketFactory } from "./event-client.js";
import { getWebSocketReconnectDelay, shouldReconnectWebSocket } from "./websocket-reconnect.js";

export function subscribeResourceChanges<T extends TSchema>(
  baseUrl: string,
  factory: WebSocketFactory,
  path: string,
  schema: T,
  onChange: (change: Static<T>) => void,
  onDisconnect?: (code: number) => void,
): () => void {
  const url = baseUrl ? new URL(`${baseUrl}${path}`) : new URL(path, globalThis.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let active = true;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let socket: EventSocket | undefined;
  let detach: (() => void) | undefined;
  const stop = (reason: string) => {
    active = false;
    if (timer !== undefined) clearTimeout(timer);
    // 协议错误也要先解绑，避免浏览器主动关闭使用的 1000 被当作可重连断开。
    detach?.();
    socket?.close(1000, reason);
    socket = undefined;
  };
  const retry = () => {
    if (!active) return;
    timer = setTimeout(connect, getWebSocketReconnectDelay(attempt++, 500, 30_000));
  };
  const connect = () => {
    if (!active) return;
    timer = undefined;
    let current: EventSocket;
    try {
      current = factory(url.toString());
    } catch {
      onDisconnect?.(1006);
      retry();
      return;
    }
    socket = current;
    const onOpen = () => {
      // 低频订阅可能一直没有消息，握手成功即可结束连续失败退避。
      attempt = 0;
    };
    const onMessage = (event: MessageEvent) => {
      if (!active || socket !== current) return;
      let message: unknown;
      try {
        message = JSON.parse(String(event.data)) as unknown;
      } catch {
        stop("Invalid resource change frame");
        onDisconnect?.(1002);
        return;
      }
      if (!Value.Check(schema, message)) {
        stop("Invalid resource change frame");
        onDisconnect?.(1002);
        return;
      }
      onChange(message);
    };
    const onClose = (event: CloseEvent) => {
      if (socket !== current) return;
      detach?.();
      socket = undefined;
      onDisconnect?.(event.code);
      // 会话失效交给现有登录流程，不持续重试被拒绝的连接。
      if (shouldReconnectWebSocket(event.code)) retry();
    };
    const onError = () => {
      current.close();
    };
    detach = () => {
      current.removeEventListener("open", onOpen);
      current.removeEventListener("message", onMessage);
      current.removeEventListener("close", onClose);
      current.removeEventListener("error", onError);
    };
    current.addEventListener("open", onOpen);
    current.addEventListener("message", onMessage);
    current.addEventListener("close", onClose);
    current.addEventListener("error", onError);
  };
  connect();
  return () => {
    stop("Resource subscription closed");
  };
}
