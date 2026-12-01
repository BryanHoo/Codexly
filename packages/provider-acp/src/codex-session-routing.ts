import { RequestError } from "@agentclientprotocol/sdk";

/** 适配器通过 Internal error 包装 Codex 的原生恢复错误，并可能追加配置目录提示。 */
export function isCodexGatewayResumeMismatch(error: unknown): boolean {
  if (!(error instanceof RequestError)) return false;
  const detail =
    error.code === -32603 && error.data && typeof error.data === "object" && "details" in error.data
      ? error.data.details
      : error.code === -32600
        ? error.message
        : undefined;
  return (
    typeof detail === "string" &&
    /^(?:failed to load configuration: )?Cannot change this thread's model provider from `[^`\r\n]+` to `custom-gateway` on resume\.(?=\r?\n|$)/u.test(
      detail,
    )
  );
}
