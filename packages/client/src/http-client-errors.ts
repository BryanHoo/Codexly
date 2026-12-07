import {
  ACP_PROJECT_CAPACITY,
  AgentMutationErrorSchema,
  type AgentMutationError,
} from "@codexly/protocol";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export class CodexlyHttpError extends Error {
  public readonly status: number;

  public constructor(status: number, statusText: string, message?: string) {
    super(message ?? `CodeAgent request failed with ${String(status)} ${statusText}`.trim());
    this.name = "CodexlyHttpError";
    this.status = status;
  }
}

export class CodexlyMutationError extends CodexlyHttpError {
  public readonly code: AgentMutationError["code"];
  public readonly retryable: boolean;

  public constructor(status: number, statusText: string, error: AgentMutationError) {
    super(status, statusText, error.message);
    this.name = "CodexlyMutationError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class CodexlyResponseError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexlyResponseError";
  }
}

export async function readHttpError(
  response: Response,
  schema: TSchema | undefined,
  onProjectCapacity: (() => void) | undefined,
): Promise<CodexlyHttpError | CodexlyResponseError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    return schema === undefined
      ? new CodexlyHttpError(response.status, response.statusText)
      : new CodexlyResponseError("CodeAgent error response is not valid JSON", { cause });
  }
  // 修改操作要求严格的错误协议；读取兼容只返回 message 的旧接口。
  if (schema !== undefined && !Value.Check(schema, body))
    return new CodexlyResponseError("CodeAgent error response does not match the protocol schema");
  if (schema !== undefined || Value.Check(AgentMutationErrorSchema, body)) {
    const error = body as AgentMutationError;
    if (error.code === ACP_PROJECT_CAPACITY) {
      try {
        onProjectCapacity?.();
      } catch {
        // 通知异常不能覆盖 HTTP 请求原有的失败语义。
      }
    }
    return new CodexlyMutationError(response.status, response.statusText, error);
  }
  const message =
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string" &&
    body.message.length > 0
      ? body.message
      : undefined;
  return new CodexlyHttpError(response.status, response.statusText, message);
}
