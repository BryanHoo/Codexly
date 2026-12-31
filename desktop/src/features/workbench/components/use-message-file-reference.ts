import { resolveChatFilePath } from "@codexly/frontend-core/project-file-reference";
import { useCurrentView } from "@codexly/ui/core/use-current-view";
import { useCallback } from "react";
import { classifyProjectFileReference, getProjectFileManagerOpenPath } from "../project-file-reference.js";
import { openProjectFileInNewWindow } from "../project-file-popup.js";
import type { MessageFileReference, MessageFileReferenceOpenMode } from "../../../shared/components/agent/message.js";
import { fileDocumentId } from "@codexly/ui/core/workbench-inspector-documents";
import type { useWorkbenchShellRuntime } from "./workbench-shell-runtime.js";
import type { ProjectOpenAppId } from "@/protocol/index.js";
import { getProjectFileManagerApp } from "./project-open-menu.js";

export function useMessageFileReference(
  shell: ReturnType<typeof useWorkbenchShellRuntime>,
  projectId: string,
  taskId: string | undefined,
) {
  const {
    client,
    runtime: { store },
    chatRootPath: selectedRootPath,
    openInspectorDocument,
    projectPathOpenLockRef,
    projectPathOpenMutationRef,
    projectOpenCapabilitiesQuery,
  } = shell;
  const isCurrentView = useCurrentView(JSON.stringify([projectId, taskId, selectedRootPath]));
  return useCallback(
    (reference: MessageFileReference, mode?: MessageFileReferenceOpenMode) => {
      const openExternalPath = (
        appId: ProjectOpenAppId,
        path: string | undefined,
        fallbackToExistingAncestor?: boolean,
      ) => {
        const mutation = projectPathOpenMutationRef.current;
        mutation.reset();
        void projectPathOpenLockRef.current
          .run(() =>
            mutation.mutateAsync({
              appId,
              ...(fallbackToExistingAncestor === undefined ? {} : { fallbackToExistingAncestor }),
              path,
            }),
          )
          .catch(() => undefined);
      };
      if (mode === "containing-folder") {
        const openCapabilities = projectOpenCapabilitiesQuery.data;
        const fileManager = getProjectFileManagerApp(openCapabilities?.apps ?? []);
        if (fileManager !== undefined && openCapabilities !== undefined) {
          openExternalPath(
            fileManager.id,
            getProjectFileManagerOpenPath(reference.path, openCapabilities.platform),
            true,
          );
        }
        return;
      }
      if (mode === "popup") {
        openProjectFileInNewWindow({
          onOpenSystemDefault: (path) => {
            openExternalPath("system-default", path);
          },
          projectId,
          reference,
          ...(selectedRootPath === undefined ? {} : { rootPath: selectedRootPath }),
          ...(taskId === undefined ? {} : { taskId }),
        });
        return;
      }
      if (reference.lookup && mode === undefined && selectedRootPath !== undefined) {
        // 只在点击缩写时查询当前工作区，异步结果不得打开到已切换的任务。
        void resolveChatFilePath(
          reference.path,
          selectedRootPath,
          (query) => client.searchProjectFiles(projectId, selectedRootPath, query, crypto.randomUUID()),
          function* () {
            for (const itemStore of store?.getState().itemStoresByKey.values() ?? []) {
              const item = itemStore.peek();
              if (item.type === "tool" || item.type === "file_change") yield item;
            }
          },
        )
          .catch(() => reference.path)
          .then((path) => {
            if (isCurrentView()) {
              const kind = classifyProjectFileReference(path);
              if (kind !== "system") {
                openInspectorDocument({ id: fileDocumentId(kind, path), rootPath: selectedRootPath, taskId, kind, reference: { path, lineNumber: reference.lineNumber } });
              }
            }
          });
        return;
      }
      const kind = classifyProjectFileReference(reference.path);
      if (mode === "system-default" || kind === "system") {
        openExternalPath("system-default", reference.path);
        return;
      }

      openInspectorDocument({ id: fileDocumentId(kind, reference.path), kind, reference, rootPath: selectedRootPath, taskId });
    },
    [
      client,
      isCurrentView,
      projectId,
      store,
      projectPathOpenLockRef,
      projectPathOpenMutationRef,
      projectOpenCapabilitiesQuery.data,
      selectedRootPath,
      openInspectorDocument,
      taskId,
    ],
  );
}
