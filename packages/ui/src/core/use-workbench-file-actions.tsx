import { useProjectRouteId } from "./server-scope.js";
import { v4 as createUuid } from "uuid";
import { getProjectFileManagerApp } from "@codexly/frontend-core/project-open-menu-model";
import { useCallback, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import type {
  AgentItem,
  OpenProjectRequest,
  ProjectFileSearchPage,
  ProjectOpenApp,
  ProjectOpenAppId,
} from "@codexly/protocol";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import {
  classifyProjectFileReference,
  resolveChatFilePath,
} from "@codexly/frontend-core/project-file-reference";
import type { MessageFileReference, MessageFileReferenceOpenMode } from "../agent/message.js";
import type { AgentFileChange } from "./file-change.js";
import type { OpenProjectFileInNewWindow } from "./project-file-popup.js";
import { useCurrentView } from "./use-current-view.js";
import { fileDocumentId, type InspectorDocument } from "./workbench-inspector-documents.js";

type Options = Readonly<{
  projectId: string;
  taskId: string | undefined;
  selectedRootPath: string | undefined;
  workspacePath: string | undefined;
  temporary: boolean;
  apps: readonly ProjectOpenApp[] | undefined;
  client: {
    searchProjectFiles(
      project: string,
      root: string,
      query: string,
      session: string,
    ): Promise<ProjectFileSearchPage>;
  };
  store:
    | { getState(): { itemStoresByKey: ReadonlyMap<string, { peek(): AgentItem }> } }
    | null
    | undefined;
  openInspectorDocument: (document: InspectorDocument) => void;
  openPopup: OpenProjectFileInNewWindow;
  open: (root: string | undefined, request: OpenProjectRequest) => Promise<unknown>;
  onError: (error: unknown, input: { path: string | undefined }) => void;
}>;

type Target = Readonly<{ appId: ProjectOpenAppId; path: string | undefined; fromMessage: boolean }>;

export function useWorkbenchFileActions({
  projectId,
  taskId,
  selectedRootPath,
  workspacePath,
  temporary,
  apps,
  client,
  store,
  openInspectorDocument,
  openPopup,
  open,
  onError,
}: Options) {
  const routeId = useProjectRouteId(projectId);
  const chatRoot = temporary ? undefined : (workspacePath ?? selectedRootPath);
  const fileManager = getProjectFileManagerApp(apps ?? []);
  const isCurrentView = useCurrentView(JSON.stringify([projectId, taskId, chatRoot]));
  const lock = useRef(createAsyncActionLock());
  const { mutateAsync, reset, isPending } = useMutation({
    meta: { actionNotification: false },
    onError,
    mutationFn: ({ appId, path, fromMessage }: Target) => {
      // 文件树按用户选中的根目录打开。聊天引用和临时任务使用宿主登记的工作目录，
      // Finder 定位文件、打开父目录和路径回退全部由后台按实际系统执行。
      const task = fromMessage || temporary ? taskId : undefined;
      const target = path ?? (temporary && task === undefined ? workspacePath : undefined);
      return open(fromMessage ? chatRoot : selectedRootPath, {
        appId,
        ...(target === undefined ? {} : { path: target }),
        ...(task === undefined ? {} : { taskId: task }),
      });
    },
  });
  const invoke = useCallback(
    (appId: ProjectOpenAppId, path?: string, fromMessage = false) => {
      void lock.current
        .run(() => {
          reset();
          return mutateAsync({ appId, path, fromMessage });
        })
        .catch(() => undefined);
    },
    [mutateAsync, reset],
  );
  const openProjectFolder = useCallback(() => {
    if (fileManager) invoke(fileManager.id);
  }, [fileManager, invoke]);
  const openProjectFile = useCallback(
    (path: string, change?: AgentFileChange) => {
      const kind = classifyProjectFileReference(path);
      if (kind === "system") {
        invoke("system-default", path);
        return;
      }
      openInspectorDocument({
        id: fileDocumentId(kind, path),
        kind,
        ...(change === undefined ? {} : { change }),
        reference: { lineNumber: null, path },
      });
    },
    [invoke, openInspectorDocument],
  );
  const openMessageFileReference = useCallback(
    (reference: MessageFileReference, mode?: MessageFileReferenceOpenMode) => {
      const onOpenSystemDefault = (path: string) => {
        invoke("system-default", path, true);
      };
      if (mode === "containing-folder") {
        if (fileManager) invoke(fileManager.id, reference.path, true);
        return;
      }
      if (mode === "popup") {
        openPopup({
          onOpenSystemDefault,
          projectId: routeId,
          reference,
          ...(taskId === undefined ? {} : { taskId }),
          ...(chatRoot === undefined ? {} : { rootPath: chatRoot }),
        });
        return;
      }
      const preview = (file: MessageFileReference) => {
        const kind = classifyProjectFileReference(file.path);
        if (kind !== "system")
          openInspectorDocument({
            id: fileDocumentId(kind, file.path),
            rootPath: chatRoot,
            taskId,
            kind,
            reference: file,
          });
      };
      if (reference.lookup && mode === undefined && chatRoot !== undefined) {
        // 缩写只查当前会话工作区，切换任务后不得把迟到的查询结果打开到另一个任务。
        void resolveChatFilePath(
          reference.path,
          chatRoot,
          (query) => client.searchProjectFiles(projectId, chatRoot, query, createUuid()),
          function* () {
            for (const itemStore of store?.getState().itemStoresByKey.values() ?? []) {
              const item = itemStore.peek();
              if (item.type === "tool" || item.type === "file_change") yield item;
            }
          },
        )
          .catch(() => reference.path)
          .then((path) => {
            if (isCurrentView()) preview({ path, lineNumber: reference.lineNumber });
          });
        return;
      }
      if (mode === "system-default" || classifyProjectFileReference(reference.path) === "system")
        onOpenSystemDefault(reference.path);
      else preview(reference);
    },
    [
      chatRoot,
      client,
      fileManager,
      invoke,
      isCurrentView,
      openInspectorDocument,
      openPopup,
      projectId,
      routeId,
      store,
      taskId,
    ],
  );
  return {
    openMessageFileReference,
    openProjectFile,
    openProjectFolder,
    openProjectPath: invoke,
    projectFolderOpenAvailable: fileManager !== undefined,
    projectFolderOpenDisabled: fileManager === undefined || isPending,
    projectOpenPending: isPending,
  };
}
