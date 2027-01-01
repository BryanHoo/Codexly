import { v4 as createUuid } from "uuid";
import {
  getMobileWorkspace,
  getServerMobileWorkspace,
  subscribeMobileWorkspace,
} from "@codexly/frontend-core/workbench-panel-breakpoints";
import { useRemoteFiles } from "../access-context.js";
import { MessageFileDownloadContext } from "./message-file-download.js";
import { QueryClientContext } from "@tanstack/react-query";
import {
  ProjectDataContext,
  ProjectRootSelectionContext,
  useWorkbenchClient,
} from "./project-context-state.js";
import {
  MessageFilePreviewContext,
  MessageFileRootContext,
  MessageImageProvider,
} from "@codexly/ui/core/message-markdown-image";
import { useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { resolveProjectRootFromSelections } from "@codexly/frontend-core/project-root-selection";

const emptyRootSelections = new Map<string, string>();

export type TimelineResourceProps = Readonly<{
  children: ReactNode;
  projectId: string;
  taskId?: string;
  rootPath: string | undefined;
}>;

export function TimelineResourceProvider({
  children,
  taskId,
  projectId,
  rootPath,
}: TimelineResourceProps) {
  const data = useContext(ProjectDataContext);
  const fallback = useWorkbenchClient();
  const client = data?.client ?? fallback;
  const projects = data?.projects;
  const rootSelections = useContext(ProjectRootSelectionContext)?.selectedRootIds;
  const queryClient = useContext(QueryClientContext);
  const remoteFiles = useRemoteFiles();
  const downloadScope = useMemo(
    () => (remoteFiles && taskId ? { projectId, taskId } : null),
    [remoteFiles, projectId, taskId],
  );
  // 普通任务不携带 workspacePath，沿用所属项目的根选择；worktree 明确绑定的目录始终优先。
  const project =
    rootPath === undefined ? projects?.find((item) => item.id === projectId) : undefined;
  const imageRootPath =
    rootPath ??
    resolveProjectRootFromSelections(project, rootSelections ?? emptyRootSelections)?.path;
  // 以任务实际工作目录解析相对图片，分屏、worktree 和历史回放均不依赖活动项目目录。
  const resolveImage = useCallback(
    (path: string) => client.getProjectImageFileUrl(projectId, imageRootPath, path, taskId),
    [client, projectId, imageRootPath, taskId],
  );
  const mobile = useSyncExternalStore(
    subscribeMobileWorkspace,
    getMobileWorkspace,
    getServerMobileWorkspace,
  );
  // 与文档工作区采用同一移动端判断，直接沿用文件链接的点击处理。
  const previewSource = useMemo<React.ContextType<typeof MessageFilePreviewContext>>(
    () =>
      mobile || queryClient === undefined
        ? null
        : {
            projectId,
            rootPath: imageRootPath,
            ...(taskId === undefined ? {} : { taskId }),
            search: (root, query, signal) =>
              client.searchProjectFiles(projectId, root, query, createUuid(), { signal }),
            read: (path, cursor, signal) =>
              client.readProjectSourceFile(projectId, imageRootPath, path, cursor, {
                signal,
                taskId,
              }),
          },
    [mobile, client, queryClient, projectId, imageRootPath, taskId],
  );
  return (
    <MessageFileDownloadContext value={downloadScope}>
      <MessageFilePreviewContext.Provider value={previewSource}>
        <MessageFileRootContext value={imageRootPath}>
          <MessageImageProvider resolveImage={resolveImage}>{children}</MessageImageProvider>
        </MessageFileRootContext>
      </MessageFilePreviewContext.Provider>
    </MessageFileDownloadContext>
  );
}
