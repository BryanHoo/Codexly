import { buildProjectFileDownloadUrl, type CodexlyClient } from "@codexly/client";
import type { OpenProjectRequest } from "@codexly/protocol";
import { toast } from "@codexly/ui/core/notifications";

import i18n from "i18next";

type OpenProjectPathOptions = Readonly<{
  remoteFiles: boolean;
  projectId: string;
  request: OpenProjectRequest;
  rootPath?: string;
  signal?: AbortSignal;
}>;

export async function openProjectPath(
  client: Pick<CodexlyClient, "openProject"> & Partial<Pick<CodexlyClient, "resourceBaseUrl">>,
  { remoteFiles, projectId, request, rootPath, signal }: OpenProjectPathOptions,
): Promise<void> {
  signal?.throwIfAborted();
  if (remoteFiles && request.appId === "system-default" && request.path !== undefined) {
    const path = request.path;
    const source = client.resourceBaseUrl?.() ?? "";
    // 浏览器无法把服务端路径交给访问者的系统应用；只在用户确认下载时传输文件。
    toast.info(i18n.t("openMenu.remoteFileTitle", { ns: "workbench" }), {
      id: JSON.stringify(["remote-file-open", source, projectId, rootPath, path]),
      description: i18n.t("openMenu.remoteFileDescription", { ns: "workbench" }),
      action: {
        label: i18n.t("openMenu.download", { ns: "workbench" }),
        onClick: () => {
          const link = document.createElement("a");
          link.href = buildProjectFileDownloadUrl(
            source,
            projectId,
            path,
            rootPath,
            request.taskId,
          );
          link.download = path.split(/[\\/]/u).at(-1) ?? path;
          // 使用浏览器原生下载，避免把大型 Office、媒体或压缩文件整体读入前端内存。
          document.body.append(link);
          link.click();
          link.remove();
        },
      },
    });
    return;
  }

  await client.openProject(projectId, rootPath, request, signal === undefined ? {} : { signal });
}
