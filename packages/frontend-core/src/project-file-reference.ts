import type { AgentMessageAttachment, ProjectFileSearchPage } from "@codexly/protocol";
import { isWindowsHostPath, joinHostPath } from "./host-path.js";

export type ProjectFileReferenceKind = "image" | "source" | "pdf" | "system";
type ChatFileHint =
  { type: "file_change"; changes: readonly { path: string }[] } | { type: "tool"; input?: unknown };

/** 点击缩写引用后复用宿主索引。优先选择根目录精确路径，其他候选必须为唯一的完整路径后缀。 */
export async function resolveChatFilePath(
  path: string,
  rootPath: string,
  search: (query: string) => Promise<ProjectFileSearchPage>,
  knownItems?: () => Iterable<ChatFileHint>,
): Promise<string> {
  if (path.length > 256 || path.split("/").some((segment) => segment === "..")) return path;
  const windows = isWindowsHostPath(rootPath);
  const key = (value: string) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
  const requested = key(path);
  const { data } = await search(windows ? requested : path);
  const exact = data.find((entry) => key(entry.path) === requested);
  if (exact) return exact.path;
  // 满页可能还有未返回的同名文件，原路径继续走受控预览并显示具体错误。
  if (data.length === 50) return path;
  const matches = data.filter((entry) => key(entry.path).endsWith("/" + requested));
  if (matches.length <= 1) return matches[0]?.path ?? path;
  const known = new Set<string>();
  // 只在出现同名候选时读取聊天已有的工具路径和差异，文件仍必须来自当前工作区搜索结果。
  for (const item of knownItems?.() ?? []) {
    if (item.type === "file_change") {
      for (const change of item.changes) known.add(key(change.path));
    } else if (item.input && typeof item.input === "object") {
      for (const field of ["filePath", "file_path"]) {
        const value = (item.input as Record<string, unknown>)[field];
        if (typeof value === "string") known.add(key(value));
      }
    }
  }
  const related = matches.filter(
    (entry) => known.has(key(entry.path)) || known.has(key(joinHostPath(rootPath, entry.path))),
  );
  return related.length === 1 ? (related[0]?.path ?? path) : path;
}

export const MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES = 1024 * 1024;

const IMAGE_PREVIEW_EXTENSIONS = new Set(["gif", "jpeg", "jpg", "png", "webp"]);

const SYSTEM_OPEN_EXTENSIONS = new Set([
  "7z",
  "avi",
  "dmg",
  "doc",
  "docm",
  "docx",
  "exe",
  "gz",
  "key",
  "mov",
  "mp3",
  "mp4",
  "numbers",
  "odp",
  "ods",
  "odt",
  "pages",
  "pkg",
  "ppt",
  "pptm",
  "pptx",
  "rar",
  "tar",
  "tgz",
  "wav",
  "xls",
  "xlsb",
  "xlsm",
  "xlsx",
  "zip",
]);

export function classifyProjectFileReference(path: string): ProjectFileReferenceKind {
  const fileName = path.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
  const extension = fileName.includes(".") ? (fileName.split(".").at(-1) ?? "") : "";
  if (extension === "pdf") return "pdf";
  if (IMAGE_PREVIEW_EXTENSIONS.has(extension)) {
    return "image";
  }
  if (SYSTEM_OPEN_EXTENSIONS.has(extension)) {
    return "system";
  }
  // 未知文本格式仍交给受控源文件读取，Server 会拒绝二进制内容。
  return "source";
}

export function classifyMessageAttachment(
  attachment: AgentMessageAttachment,
): ProjectFileReferenceKind {
  // PDF 交给原生查看器，不受文本预览大小上限限制。
  if (
    attachment.mediaType.split(";")[0]?.trim().toLowerCase() === "application/pdf" ||
    classifyProjectFileReference(attachment.name) === "pdf"
  )
    return "pdf";
  if (attachment.kind === "image") {
    return "image";
  }
  if (attachment.kind === "text") {
    return "source";
  }
  // 音视频和已知二进制文件保留直接打开入口，不为它们额外请求文本预览。
  if (
    /^(?:audio|video)\//iu.test(attachment.mediaType) ||
    /\.(?:bin|m4a|ogg|webm)$/iu.test(attachment.name)
  )
    return "system";
  return classifyProjectFileReference(attachment.name) === "source" ? "source" : "system";
}
