import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { AcpAgentLaunchOptions } from "../../provider-acp/src/agent-launcher.js";
import { observeAcpProcess, type AcpProcessCommand } from "../../provider-acp/src/process.js";

export class CodefreeStartupTimeout extends Error {}

const MAX_ERROR_BYTES = 8_192;

export class CodefreePromptError extends Error {}

function errorFields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function codefreeErrorMessage(error: unknown): string | undefined {
  const fields = errorFields(error);
  const native = errorFields(fields?.["data"]);
  const responseBody = native?.["responseBody"];
  let response: Record<string, unknown> | undefined;
  if (typeof responseBody === "string" && responseBody.length <= MAX_ERROR_BYTES) {
    // 模型服务的提示可能位于 APIError.data.responseBody，外层 message 仅包含 HTTP 状态。
    try {
      response = errorFields(JSON.parse(responseBody));
    } catch {
      // 任意原始响应正文可能含诊断信息，仅提取结构化错误消息。
    }
  }
  for (const value of [
    errorFields(response?.["error"])?.["message"],
    response?.["message"],
    native?.["message"],
    errorFields(fields?.["error"])?.["message"],
    fields?.["message"],
    fields?.["error"],
    error,
  ]) {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, MAX_ERROR_BYTES);
  }
}

async function readPromptError(response: Response): Promise<string | undefined> {
  const contentType = response.headers.get("content-type") ?? "";
  const json = contentType.includes("json");
  if (
    !response.body ||
    (!json && !(response.status === 426 && contentType.startsWith("text/plain")))
  )
    return;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BYTES) return;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    // 只提取原生错误消息。结构化诊断的其他字段不进入会话或通知。
    return codefreeErrorMessage(json ? (JSON.parse(text) as unknown) : text);
  } catch {
    return;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** 环回服务仅由当前宿主持有；随机密码不经过命令行，HTTP 不使用用户的出站代理。 */
export async function startCodefreeServer(
  spec: AcpProcessCommand,
  options: AcpAgentLaunchOptions,
  allowSignedOut = false,
): Promise<CodefreeServer> {
  options.signal?.throwIfAborted();
  const password = randomBytes(32).toString("hex");
  const authorization = "Basic " + Buffer.from("codexly:" + password).toString("base64");
  // 支持 node launcher.js 等包装命令。旧配置里的 acp 子命令在启动边界截断。
  const index = spec.args.findIndex((arg) => arg === "acp" || arg === "serve");
  const prefix = index < 0 ? spec.args : spec.args.slice(0, index);
  // Rust 已给适配器分配独立进程组。serve 再自行建组会逃过宿主取消和崩溃回收。
  // 独立 ACP 客户端没有原生守卫，仍由适配器负责整个服务进程组。
  const detached = process.platform !== "win32" && !process.env["CODEXLY_ACP_LIFETIME_SOCKET"];
  const child = spawn(
    spec.command,
    [...prefix, "serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: spec.cwd,
      detached,
      windowsHide: true,
      env: {
        ...process.env,
        ...spec.env,
        OPENCODE_SERVER_USERNAME: "codexly",
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const observe = observeAcpProcess(child, options);
  const ready = Promise.withResolvers<string>();
  const life = new AbortController();
  const exited = new Promise<void>((resolve) =>
    child.once("close", () => {
      const error = new Error("CodeFree O 服务已退出");
      life.abort(error);
      ready.reject(error);
      resolve();
    }),
  );
  child.once("error", ready.reject);
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/i.exec(line);
    if (match?.[1]) ready.resolve(match[1]);
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    life.abort();
    return (closing ??= observe.cleanup(exited, detached));
  };
  const deadline = AbortSignal.timeout(options.handshakeTimeoutMs ?? 12_000);
  const startup = AbortSignal.any([
    life.signal,
    deadline,
    ...(options.signal ? [options.signal] : []),
  ]);
  const abort = () => {
    ready.reject(startup.reason);
  };
  startup.addEventListener("abort", abort, { once: true });
  let stage = "服务启动";
  try {
    const base = await ready.promise;
    const request = async (
      path: string,
      cwd: string,
      body?: unknown,
      signal = life.signal,
      method = body === undefined ? "GET" : "POST",
    ) => {
      const url = new URL(path, base);
      if (cwd) url.searchParams.set("directory", cwd);
      const response = await fetch(url, {
        redirect: "error",
        method,
        headers: { authorization, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([life.signal, signal]),
      });
      if (!response.ok) {
        if (
          method === "POST" &&
          /^\/session\/[^/]+\/(?:prompt_async|command)$/.test(url.pathname)
        ) {
          const message = await readPromptError(response);
          if (message) throw new CodefreePromptError(message);
        }
        await response.body?.cancel().catch(() => undefined);
        if (method === "DELETE" && response.status === 404) return response;
        throw new Error(`CodeFree O ${url.pathname} 返回 HTTP ${String(response.status)}`);
      }
      return response;
    };
    const json = async <T>(path: string, cwd: string, body?: unknown, signal?: AbortSignal) =>
      (await (await request(path, cwd, body, signal)).json()) as T;
    // 仅限制握手探测，浏览器授权与回调轮询沿用独立的用户交互时限。
    const probe = <T>(path: string) =>
      json<T>(path, spec.cwd, undefined, AbortSignal.any([startup, AbortSignal.timeout(4_000)]));
    stage = "服务健康检查";
    const health = await probe<{ version: string }>("/global/health");
    interface Status {
      authenticated: unknown;
      login?: { state: string; authUrl?: string };
    }
    stage = "登录状态检查";
    let auth = await probe<Status>("/codefree/auth/status");
    if (auth.authenticated !== true && !allowSignedOut) throw RequestError.authRequired();
    // OAuth 回调监听器属于当前 serve。只有显式 authenticate 才启动登录，并始终在同一进程确认结果。
    let pending: Promise<void> | undefined;
    async function login(cancel: AbortSignal) {
      const signal = AbortSignal.any([cancel, life.signal, AbortSignal.timeout(135_000)]);
      auth = await json<Status>("/codefree/auth/login", spec.cwd, {}, signal);
      let offered = false;
      while (!auth.authenticated && auth.login?.state === "running") {
        if (!offered && auth.login.authUrl) {
          options.onStderrLine?.(auth.login.authUrl);
          offered = true;
        }
        await sleep(400, undefined, { signal });
        auth = await json<Status>("/codefree/auth/status", spec.cwd, undefined, signal);
      }
      if (auth.authenticated !== true) throw RequestError.authRequired();
    }
    observe.ready();
    return {
      request,
      json,
      version: health.version,
      close,
      exited,
      signal: life.signal,
      get authenticated() {
        return auth.authenticated === true;
      },
      async logout(signal) {
        // 托管账号可能拒绝退出，只有厂商明确确认后才能清除本进程的登录状态。
        const status = await json<Status>("/codefree/auth/logout", spec.cwd, {}, signal);
        if (status.authenticated !== false) throw new Error("CodeFree O 未确认退出");
        auth = status;
      },
      login(signal) {
        if (auth.authenticated === true) return Promise.resolve();
        return (pending ??= login(signal).finally(() => {
          pending = undefined;
        }));
      },
    };
  } catch (error) {
    if (!options.signal?.aborted && !(error instanceof RequestError)) observe.startFailed();
    await close().catch(() => undefined);
    if (error instanceof Error && error.name === "TimeoutError")
      throw new CodefreeStartupTimeout("CodeFree O " + stage + "超时，请重试", { cause: error });
    throw error;
  } finally {
    startup.removeEventListener("abort", abort);
  }
}
export interface CodefreeServer {
  readonly authenticated: boolean;
  logout(signal: AbortSignal): Promise<void>;
  login(signal: AbortSignal): Promise<void>;
  request(
    path: string,
    cwd: string,
    body?: unknown,
    signal?: AbortSignal,
    method?: string,
  ): Promise<Response>;
  json<T>(path: string, cwd: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  readonly version: string;
  readonly exited: Promise<void>;
  readonly signal: AbortSignal;
  close(): Promise<void>;
}
