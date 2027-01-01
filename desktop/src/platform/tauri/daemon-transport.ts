import type { CodexlyClientOptions } from "@codexly/client";
import { Channel } from "@tauri-apps/api/core";
import { v4 as createUuid } from "uuid";
import {
  applicationPerformanceMetrics,
  PERFORMANCE_MONITORING_ENABLED,
} from "../../shared/performance/performance-metrics.js";
import { nativeResourceBase } from "../native-asset-url.js";
import { invoke } from "./native-invoke.js";
import { createRuntimeEventAcknowledger, type RuntimeDelivery } from "./runtime-event-ack.js";

function cancel(requestId: string) {
  void invoke("cancel_native_request", { requestId }).catch(() => undefined);
}

function target(value: string) {
  const url = new URL(value);
  if (!(url.protocol === "http:" || url.protocol === "ws:") || url.username || url.password || url.hostname !== "localhost" || url.port || !url.pathname.startsWith("/v1/"))
    throw new TypeError("Invalid daemon URL");
  return url.pathname + url.search;
}

export const daemonFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const { signal, method } = request;
  signal.throwIfAborted();
  const requestId = createUuid();
  const headers: Record<string, string> = {
    "x-request-id": requestId,
    "x-request-method": method,
    "x-request-path": target(request.url),
  };
  for (const key of ["content-type", "idempotency-key"]) {
    const value = request.headers.get(key);
    if (value !== null) headers[`x-request-${key}`] = value;
  }
  // 由浏览器序列化 FormData，边界和原始附件字节一起交付，避免转成数字数组或 Base64。
  const bytes = new Uint8Array(await request.arrayBuffer());
  signal.throwIfAborted();
  let onAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason);
      cancel(requestId);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const frame = await Promise.race([invoke<ArrayBuffer>("daemon_request", bytes, { headers }), aborted]);
    // 前两字节以网络字节序携带真实 HTTP 状态。错误正文仍交给 SDK 按共享 Schema 解码。
    const status = new DataView(frame).getUint16(0);
    return new Response(status === 204 ? null : new Uint8Array(frame, 2), {
      status,
      headers: { "content-type": "application/json" },
    });
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
};

class DaemonSocket extends EventTarget {
  readonly #id = createUuid();
  readonly #ack = createRuntimeEventAcknowledger();
  #closed = false;
  #streamId: number | undefined;
  #sequence = 0;

  constructor(url: string) {
    super();
    const path = target(url);
    let opened = false;
    const onEvent = new Channel<RuntimeDelivery & {
      data: string | null;
      timing?: [enqueuedAtUnixMs: number, unacknowledged: number];
    }>();
    onEvent.onmessage = (frame) => {
      if (this.#closed) return;
      if (!opened) {
        opened = true;
        this.#streamId = frame.streamId;
        this.dispatchEvent(new Event("open"));
      }
      // 空帧只表示握手完成，低频资源流无需等到首次修改才结束重连退避。
      if (this.#closed || frame.data === null) return;
      if (frame.timing) {
        const [enqueuedAt, depth] = frame.timing;
        applicationPerformanceMetrics.recordEnqueueToWebView(enqueuedAt, Date.now());
        applicationPerformanceMetrics.recordIpcEvent(depth, performance.now());
      }
      this.dispatchEvent(new MessageEvent("message", { data: frame.data }));
      this.#ack(frame);
    };
    void invoke<number>("daemon_subscribe", {
      path, requestId: this.#id, onEvent, profile: PERFORMANCE_MONITORING_ENABLED,
    }).then(
      (code) => this.#finish(code),
      () => {
        if (this.#closed) return;
        this.dispatchEvent(new Event("error"));
        this.#finish(1006);
      },
    );
  }

  send(data: string) {
    if (this.#closed || this.#streamId === undefined) return;
    void invoke("daemon_send", { streamId: this.#streamId, sequence: ++this.#sequence, data }).catch(() => {
      // 无法传递最新订阅时断开旧连接，交给 SDK 按最新检查点重建。
      this.close(1006);
    });
  }

  close(code = 1000) {
    if (this.#closed) return;
    cancel(this.#id);
    this.#finish(code);
  }

  #finish(code: number) {
    if (this.#closed) return;
    this.#closed = true;
    this.#ack.dispose();
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

export const daemonTransport: CodexlyClientOptions = {
  baseUrl: "http://localhost",
  resourceBaseUrl: nativeResourceBase,
  fetch: daemonFetch,
  webSocketFactory: (url) => new DaemonSocket(url),
};
