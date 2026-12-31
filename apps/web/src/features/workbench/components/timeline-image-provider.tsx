import {
  getMobileWorkspace,
  getServerMobileWorkspace,
  subscribeMobileWorkspace,
} from "@codexly/frontend-core/workbench-panel-breakpoints";
import { QueryClientContext } from "@tanstack/react-query";
import { buildProjectImageFileUrl } from "@codexly/client";
import {
  MessageFilePreviewContext,
  MessageFileRootContext,
  MessageImageProvider,
} from "@codexly/ui/core/message-markdown-image";
import { useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import {
  ProjectDataContext,
  ProjectRootSelectionContext,
} from "../../projects/project-context-state.js";
import { resolveProjectRootFromSelections } from "../../projects/project-root-selection.js";

const emptyRootSelections = new Map<string, string>();

export function TimelineImageProvider({
  children,
  taskId,
  projectId,
  rootPath,
}: {
  children: ReactNode;
  projectId: string;
  taskId?: string;
  rootPath: string | undefined;
}) {
  const projectData = useContext(ProjectDataContext);
  const queryClient = useContext(QueryClientContext);
  const { client, projects } = projectData ?? {};
  const rootSelections = useContext(ProjectRootSelectionContext)?.selectedRootIds;
  // 普通任务不携带 workspacePath，沿用所属项目的根选择；worktree 明确绑定的目录始终优先。
  const project =
    rootPath === undefined ? projects?.find((item) => item.id === projectId) : undefined;
  const imageRootPath =
    rootPath ??
    resolveProjectRootFromSelections(project, rootSelections ?? emptyRootSelections)?.path;
  // 以任务实际工作目录解析相对图片，分屏、worktree 和历史回放均不依赖活动项目目录。
  const resolveImage = useCallback(
    (path: string) => buildProjectImageFileUrl("", projectId, path, imageRootPath, taskId),
    [projectId, imageRootPath, taskId],
  );
  const mobile = useSyncExternalStore(
    subscribeMobileWorkspace,
    getMobileWorkspace,
    getServerMobileWorkspace,
  );
  // 与文档工作区采用同一移动端判断，直接沿用文件链接的点击处理。
  const previewSource = useMemo<React.ContextType<typeof MessageFilePreviewContext>>(
    () =>
      mobile || client === undefined || queryClient === undefined
        ? null
        : {
            projectId,
            rootPath: imageRootPath,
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
