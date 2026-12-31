import {
  invoke as tauriInvoke,
  type InvokeArgs,
  type InvokeOptions,
} from "@tauri-apps/api/core";

export class NativeCommandError extends Error {
  public readonly code: string;
  public readonly rpcCode: number | null;

  public constructor(code: string, message: string, rpcCode: number | null = null) {
    super(message);
    this.name = "NativeCommandError";
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

export function normalizeNativeError(error: unknown): unknown {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    const rpcCode = "rpcCode" in error && typeof error.rpcCode === "number" ? error.rpcCode : null;
    return new NativeCommandError(error.code, error.message, rpcCode);
  }
  // Tauri 参数校验等框架错误以字符串拒绝，统一包装后保留原始诊断信息。
  if (typeof error === "string" && error.trim().length > 0) return new Error(error);
  return error;
}

export type NativeInvoke = <T>(
  command: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
) => Promise<T>;

declare global {
  interface Window {
    __CODEAGENT_WEBVIEW_TEST_INVOKE__?: NativeInvoke;
  }
}

export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  // 测试传输层仅存在于专用构建，生产路径始终调用 Tauri IPC。
  const transport = (import.meta.env.VITE_WEBVIEW_TEST === "1"
    ? window.__CODEAGENT_WEBVIEW_TEST_INVOKE__
    : undefined) ?? tauriInvoke;
  try {
    if (args === undefined) return await transport<T>(command);
    return await (options === undefined ? transport<T>(command, args) : transport<T>(command, args, options));
  } catch (error) {
    throw normalizeNativeError(error);
  }
}
