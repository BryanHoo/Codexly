import { invoke } from "@tauri-apps/api/core";
import { invoke as invokeNative } from "./native-invoke.js";

/** 使用原生剪贴板绕过 WebView 的用户手势限制，仅在明确复制时发送一次文本。 */
export function copyText(text: string): Promise<void> {
  return invoke<void>("plugin:clipboard-manager|write_text", { text });
}

export function readTaskSessionId(projectId: string, taskId: string) {
  // 目录读取无需准备 Agent 运行时或订阅事件。
  return invokeNative<{ sessionId: string | null }>("acp_task_request", {
    projectId,
    method: "task.session_id.read",
    params: { taskId },
  });
}
