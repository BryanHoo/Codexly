import type { TextFileEditorLabels } from "./text-file-editor-labels.js";
import { notificationGuidance } from "./action-feedback.js";
import type {
  ProjectTextFile,
  SaveProjectTextFileRequest,
  SaveProjectTextFileResponse,
} from "@codexly/protocol";
export type { ProjectTextFile, SaveProjectTextFileRequest, SaveProjectTextFileResponse };
export * from "./text-file-editor-labels.js";

export function projectFileReadError(
  error: unknown,
  labels: Pick<TextFileEditorLabels, "fileNotFound" | "language">,
): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return;
  // 确认不存在或被拒绝的文件不能通过下载恢复。其他错误仍允许重试或下载不支持预览的格式。
  switch (error.code) {
    case "PROJECT_FILE_NOT_FOUND":
      return labels.fileNotFound;
    case "PROJECT_PATH_OUTSIDE_WORKSPACE":
    case "PROJECT_PATH_PROTECTED":
    case "PROJECT_PATH_SYMLINK":
    case "PROJECT_FILE_PERMISSION_DENIED":
      return notificationGuidance(error.code, labels.language);
  }
}
