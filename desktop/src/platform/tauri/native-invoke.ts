import { ACP_PROJECT_CAPACITY, ACP_PROJECT_CAPACITY_MESSAGE } from "@codexly/protocol";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import {
  invoke as tauriInvoke,
  type InvokeArgs,
  type InvokeOptions,
} from "@tauri-apps/api/core";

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
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ACP_REQUEST_FAILED" &&
      "message" in error &&
      error.message === ACP_PROJECT_CAPACITY
    ) {
      notifyAcpProjectCapacity();
      throw { ...error, code: ACP_PROJECT_CAPACITY, message: ACP_PROJECT_CAPACITY_MESSAGE };
    }
    throw error;
  }
}
