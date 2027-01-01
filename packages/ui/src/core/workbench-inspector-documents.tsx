import { v4 as createUuid } from "uuid";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";
import { useCallback } from "react";
import { documentResourceId } from "@codexly/frontend-core/document-presentation";
import { useDocumentWorkspace } from "./use-document-workspace.js";
import type { AgentFileChange } from "./file-change.js";
import type { MessageFileReference } from "../agent/message.js";
import type { ProjectGitCommit } from "@codexly/protocol";

type InspectorDocumentContent =
  | Readonly<{
      id: string;
      kind: "source" | "image" | "pdf";
      reference: MessageFileReference;
      change?: AgentFileChange;
      projectId?: string;
      taskId?: string | undefined;
    }>
  | Readonly<{ id: string; kind: "diff"; change: AgentFileChange }>
  | Readonly<{ id: string; kind: "review"; changes: readonly AgentFileChange[] }>
  | Readonly<{ id: string; kind: "commit"; commit: ProjectGitCommit; repository?: string }>;

// 标签记住打开时的工作树，切换同项目任务后仍指向原始资源。
export type InspectorDocument = InspectorDocumentContent &
  Readonly<{ rootPath?: string | undefined }>;

export function fileDocumentId(kind: "source" | "image" | "pdf" | "diff", path: string): string {
  return `${kind}:${path.replaceAll("\\", "/")}`;
}

export function documentTabId(id: string): `document:${string}` {
  return `document:${encodeURIComponent(id)}`;
}

export function closeInspectorDocument(
  documents: readonly InspectorDocument[],
  id: string,
): InspectorDocument[] {
  return documents.filter((document) => document.id !== id);
}

export function useWorkbenchDocuments(
  projectId: string,
  viewKey: string,
  selectedRootPath: string | undefined,
  setInspectorOpen: (open: boolean) => void,
  setSidebarOpen: (open: boolean) => void,
) {
  const documentWorkspace = useDocumentWorkspace<InspectorDocument>(projectId, viewKey);
  const { open } = documentWorkspace;
  const openInspectorDocument = useCallback(
    (document: InspectorDocument) => {
      // 文件树和搜索使用打开时的根目录。只有聊天引用携带原任务授权，之后切换路由不改变读写位置。
      const rootPath = "rootPath" in document ? document.rootPath : selectedRootPath;
      const scoped = rootPath === undefined ? document : { ...document, rootPath };
      void open(
        "reference" in scoped
          ? {
              ...scoped,
              id: documentResourceId(
                scoped.kind,
                scoped.reference.path,
                scoped.projectId ?? projectId,
                rootPath,
                scoped.taskId,
              ),
            }
          : scoped.kind === "diff"
            ? { ...scoped, id: documentResourceId("diff", scoped.change.path, projectId, rootPath) }
            : scoped,
      );
      if (window.matchMedia("(max-width: 1100px)").matches) setInspectorOpen(false);
      if (window.matchMedia("(max-width: 760px)").matches) setSidebarOpen(false);
    },
    [open, projectId, selectedRootPath, setInspectorOpen, setSidebarOpen],
  );
  // 文件标签可在切换任务后再次打开差异，必须沿用标签的根目录。直接点项目树时使用选中目录。
  const openFileDiff = useCallback(
    (change: AgentFileChange, rootPath = selectedRootPath) => {
      openInspectorDocument({
        id: fileDocumentId("diff", change.path),
        change,
        kind: "diff",
        rootPath,
      });
    },
    [openInspectorDocument, selectedRootPath],
  );
  const openFileReview = useCallback(
    (changes: readonly AgentFileChange[]) => {
      openInspectorDocument({ id: "review:" + createUuid(), changes, kind: "review" });
    },
    [openInspectorDocument],
  );
  return {
    openFileDiff,
    openFileReview,
    documentWorkspace,
    inspectorDocuments: documentWorkspace.documents,
    removeInspectorDocument: documentWorkspace.close,
    openInspectorDocument,
  };
}

// 从后台标签继续打开相对链接时，复用该文件的授权，不能借用当前会话的根目录。
export function openDocumentLink(
  open: (document: InspectorDocument) => void,
  source: InspectorDocument,
  path: string,
) {
  const kind = classifyProjectFileReference(path);
  if (kind === "system" || !("reference" in source)) return;
  open({
    id: fileDocumentId(kind, path),
    kind,
    reference: { path, lineNumber: null },
    rootPath: source.rootPath,
    taskId: source.taskId,
    ...(source.projectId === undefined ? {} : { projectId: source.projectId }),
  });
}
