import { createPersistentDismissals } from "./persistent-dismissals.js";

export function createAcpQuestionDismissals(
  read: (key: string) => string | null,
  write: (key: string, value: string) => void | Promise<void>,
) {
  // ACP 为每个请求生成 UUID。逐请求写入可保留不同任务同时关闭的记录。
  const dismissals = createPersistentDismissals(
    "codeagent:acp-question-dismissed:v1:",
    read,
    write,
  );
  const has = (request: { type: string; requestId: string }) => {
    if (
      request.type !== "mcp_elicitation" ||
      !("acp" in request) ||
      request.acp !== true ||
      !("mode" in request) ||
      request.mode !== "form"
    )
      return false;
    return dismissals.has(request.requestId);
  };
  return {
    dismiss: dismissals.dismiss,
    useHasDismissed() {
      dismissals.useRevision();
      return has;
    },
  };
}
