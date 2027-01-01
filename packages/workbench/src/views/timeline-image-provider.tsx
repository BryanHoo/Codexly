import {
  getMobileWorkspace,
  getServerMobileWorkspace,
  subscribeMobileWorkspace,
} from "@codexly/frontend-core/workbench-panel-breakpoints";
import { QueryClientContext } from "@tanstack/react-query";
import type { CodexlyClient } from "@codexly/client";
import type { Project } from "@codexly/protocol";
import {
  MessageFilePreviewContext,
  MessageFileRootContext,
  MessageImageProvider,
} from "@codexly/ui/core/message-markdown-image";
import { useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { resolveProjectRootFromSelections } from "@codexly/frontend-core/project-root-selection";

const emptyRootSelections = new Map<string, string>();

export type TimelineImageProps = Readonly<{
  children: ReactNode;
  projectId: string;
  taskId?: string;
  rootPath: string | undefined;
}>;

export function TimelineImageProvider({
  children,
  taskId,
  projectId,
  rootPath,
  projects,
  client,
  rootSelections,
}: TimelineImageProps & {
  client: Pick<
    CodexlyClient,
    "getProjectImageFileUrl" | "searchProjectFiles" | "readProjectSourceFile"
  >;
  projects: readonly Project[] | undefined;
  rootSelections: ReadonlyMap<string, string> | undefined;
}) {
  const queryClient = useContext(QueryClientContext);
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
              client.searchProjectFiles(projectId, root, query, crypto.randomUUID(), { signal }),
            read: (path, cursor, signal) =>
              client.readProjectSourceFile(projectId, imageRootPath, path, cursor, {
                signal,
                taskId,
              }),
          },
    [mobile, client, queryClient, projectId, imageRootPath, taskId],
  );
  return (
    <MessageFilePreviewContext.Provider value={previewSource}>
      <MessageFileRootContext value={imageRootPath}>
        <MessageImageProvider resolveImage={resolveImage}>{children}</MessageImageProvider>
      </MessageFileRootContext>
    </MessageFilePreviewContext.Provider>
  );
}
