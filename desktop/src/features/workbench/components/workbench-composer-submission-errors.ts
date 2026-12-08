import { isSubmissionOutcomeUnknown } from "@codexly/frontend-core/prompt-delivery";
import type { AgentModel } from "@/protocol/index.js";
import { NativeCommandError } from "../../../platform/tauri/native-client.js";

export function toPromptSubmissionError(error: unknown, t: (key: string) => string): Error {
  if (isSubmissionOutcomeUnknown(error)) return new Error(t("composer.submissionOutcomeUnknown"));
  if (error instanceof NativeCommandError) {
    const key = ({
      CODEX_THREAD_BUSY: "composer.threadBusy",
      GOAL_OBJECTIVE_REQUIRED: "composer.goalObjectiveRequired",
      GOAL_OBJECTIVE_TOO_LONG: "composer.goalObjectiveTooLong",
      GOAL_STRUCTURED_INPUT_UNSUPPORTED: "composer.goalStructuredInputUnsupported",
    } as Readonly<Record<string, string>>)[error.code];
    if (key !== undefined) return new NativeCommandError(error.code, t(key), error.rpcCode);
  }
  return error instanceof Error ? error : new Error(t("composer.operationFailed"));
}
type AttachmentModalityInput = Readonly<{
  kind: string;
  mediaType: string;
  name: string;
}>;

export function findUnsupportedInputModality(
  attachments: readonly AttachmentModalityInput[],
  inputModalities: AgentModel["inputModalities"],
): "audio" | "image" | undefined {
  // 自定义 /models 目录允许省略输入能力，缺省表示未知，交由供应商校验。
  // 只有明确声明的能力列表才用于拦截，避免发送前抛出异常且没有任何界面反馈。
  if (inputModalities === undefined) return undefined;
  for (const attachment of attachments) {
    if (attachment.kind === "image" && !inputModalities.includes("image")) {
      return "image";
    }
    const isAudio =
      attachment.mediaType.startsWith("audio/") ||
      /\.(?:m4a|mp3|ogg|wav|webm)$/iu.test(attachment.name);
    if (isAudio && !inputModalities.includes("audio")) {
      return "audio";
    }
  }
  return undefined;
}
