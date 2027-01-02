import { parseProjectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { QueryClientProvider } from "@tanstack/react-query";
import { createWorkspaceQueryClient } from "../workspace-query-client.js";
import { WorkbenchClientContext } from "./project-context-state.js";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";
import { useEffect, useMemo, useState } from "react";

import { nativeFileWindow } from "../project-file-popup.js";
import { useWorkbenchClient } from "./project-context-state.js";
import type { ProjectFilePopupSearch } from "@codexly/ui/core/project-file-popup";
import { ProjectSourcePanel } from "./project-source-panel.js";

export function ProjectFilePopupPage({
  projectId: route,
  search,
}: Readonly<{ projectId: string; search: ProjectFilePopupSearch }>) {
  const local = useWorkbenchClient();
  const { connectionId, projectId } = parseProjectRouteId(route);
  // 文件窗口不需要服务器列表，只按路由访问已授权的文件资源，禁止复用本机同路径的缓存。
  const remote = useMemo(
    () =>
      connectionId
        ? { client: local.forConnection(connectionId), cache: createWorkspaceQueryClient() }
        : null,
    [local, connectionId],
  );
  const content = <FilePreview key={route} projectId={projectId} search={search} />;
  return remote ? (
    <WorkbenchClientContext value={remote.client}>
      <QueryClientProvider client={remote.cache}>{content}</QueryClientProvider>
    </WorkbenchClientContext>
  ) : (
    content
  );
}

function FilePreview({
  projectId,
  search: initialSearch,
}: Readonly<{ projectId: string; search: ProjectFilePopupSearch }>) {
  const client = useWorkbenchClient();
  const [search, setSearch] = useState(initialSearch);
  // 命名窗口会被再次打开；路由传入新文件时同步目标，避免继续显示上次内部跳转的文件。
  useEffect(() => {
    setSearch(initialSearch);
  }, [initialSearch]);
  const fileName = search.path.split(/[\\/]/u).at(-1) ?? search.path;

  useEffect(() => {
    document.title = fileName;
  }, [fileName]);

  return (
    <main className="h-full min-h-0 bg-raised">
      <ProjectSourcePanel
        client={client}
        onClose={
          nativeFileWindow?.close ??
          (() => {
            window.close();
          })
        }
        onOpenProjectFile={(path) => {
          const previewKind = classifyProjectFileReference(path);
          if (previewKind !== "system")
            setSearch({ ...search, path, previewKind, lineNumber: null });
        }}
        previewKind={search.previewKind}
        projectId={projectId}
        taskId={search.taskId}
        reference={{ lineNumber: search.lineNumber, path: search.path }}
        {...(search.rootPath === undefined ? {} : { rootPath: search.rootPath })}
      />
    </main>
  );
}
