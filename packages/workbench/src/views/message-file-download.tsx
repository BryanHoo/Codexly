import { useWorkbenchClient } from "./project-context-state.js";
import { createContext, useContext } from "react";
import { buildProjectFileDownloadUrl } from "@codexly/client";

import type { MessageFileReference } from "@codexly/ui/agent/message";

export type MessageFileDownload = Readonly<{
  name: string;
  url: string;
}>;

export const MessageFileDownloadContext = createContext<Readonly<{
  projectId: string;
  taskId: string;
}> | null>(null);

export function useMessageFileDownload(
  reference: MessageFileReference,
): MessageFileDownload | null {
  const client = useWorkbenchClient();
  const scope = useContext(MessageFileDownloadContext);
  if (!scope || !reference.path) return null;
  // 与预览使用相同的任务授权。另一窗口切换项目根目录或工作树时，下载仍取自任务自己的目录。
  return {
    name: reference.path.split(/[\\/]/u).at(-1) ?? reference.path,
    url: buildProjectFileDownloadUrl(
      client.resourceBaseUrl(),
      scope.projectId,
      reference.path,
      undefined,
      scope.taskId,
    ),
  };
}
