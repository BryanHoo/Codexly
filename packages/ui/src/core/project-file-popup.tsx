import type { MessageFileReference } from "../agent/message.js";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";

export type ProjectFilePopupSearch = Readonly<{
  lineNumber: number | null;
  path: string;
  previewKind: "image" | "source" | "pdf";
  rootPath?: string;
  taskId?: string;
}>;

type OpenProjectFileInNewWindowOptions = Readonly<{
  onOpenSystemDefault: (path: string) => void;
  projectId: string;
  reference: MessageFileReference;
  rootPath?: string;
  taskId?: string;
}>;

export type OpenProjectFileInNewWindow = (options: OpenProjectFileInNewWindowOptions) => void;

function parseLineNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const lineNumber = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) {
    throw new TypeError("Project file popup lineNumber must be a positive integer");
  }
  return lineNumber;
}

export function parseProjectFilePopupSearch(
  search: Record<string, unknown>,
): ProjectFilePopupSearch {
  const path = search["path"];
  const previewKind = search["previewKind"];
  const rootPath = search["rootPath"];
  const taskId = search["taskId"];
  if (taskId !== undefined && (typeof taskId !== "string" || !taskId)) {
    throw new TypeError("Project file popup taskId is invalid");
  }
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("Project file popup path is required");
  }
  if (previewKind !== "image" && previewKind !== "source" && previewKind !== "pdf") {
    throw new TypeError("Project file popup previewKind is invalid");
  }
  if (rootPath !== undefined && typeof rootPath !== "string") {
    throw new TypeError("Project file popup rootPath is invalid");
  }

  return {
    lineNumber: parseLineNumber(search["lineNumber"]),
    path,
    previewKind,
    ...(rootPath === undefined ? {} : { rootPath }),
    ...(taskId === undefined ? {} : { taskId }),
  };
}

export function buildProjectFilePopupUrl(
  locationHref: string,
  projectId: string,
  reference: MessageFileReference,
  rootPath?: string,
  taskId?: string,
): string {
  const previewKind = classifyProjectFileReference(reference.path);
  if (previewKind === "system") {
    throw new TypeError("System-default files do not have an internal popup URL");
  }

  const url = new URL(`/p/${encodeURIComponent(projectId)}/file`, locationHref);
  url.searchParams.set("path", reference.path);
  url.searchParams.set("previewKind", previewKind);
  if (reference.lineNumber !== null) {
    url.searchParams.set("lineNumber", String(reference.lineNumber));
  }
  if (rootPath !== undefined) {
    url.searchParams.set("rootPath", rootPath);
  }
  if (taskId !== undefined) url.searchParams.set("taskId", taskId);
  return url.href;
}

// 浏览器与原生窗口只接收同一份校验后的路径和任务授权参数。
export function createProjectFileOpener(show: (url: URL) => void): OpenProjectFileInNewWindow {
  return ({ onOpenSystemDefault, projectId, reference, rootPath, taskId }) => {
    if (classifyProjectFileReference(reference.path) === "system") {
      onOpenSystemDefault(reference.path);
      return;
    }
    show(
      new URL(
        buildProjectFilePopupUrl(window.location.href, projectId, reference, rootPath, taskId),
      ),
    );
  };
}
