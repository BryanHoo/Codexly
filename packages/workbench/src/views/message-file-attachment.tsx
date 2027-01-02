import { notifyActionError } from "../action-notifications.js";
import { useWorkbenchClient } from "./project-context-state.js";
import { MessageImageAttachment } from "./message-image-attachment.js";
import { getTaskRoute, projectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { MessageSourceAttachment } from "./message-source-attachment.js";
import { Link } from "@tanstack/react-router";
import { PdfAttachment } from "@codexly/ui/core/pdf-attachment";
import {
  classifyMessageAttachment,
  MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES,
} from "@codexly/frontend-core/project-file-reference";
import type { AgentMessageAttachment } from "@codexly/protocol";
import type { ReactNode } from "react";

import i18n from "i18next";
import { Attachment, AttachmentInfo, AttachmentPreview } from "./attachments.js";
import { cn } from "@codexly/ui/lib/utils";
import { useRemoteFiles } from "../access-context.js";
import { LanDownloadContextMenu } from "./lan-download-context-menu.js";

type MessageFileAttachmentProps = Readonly<{
  attachment: AgentMessageAttachment;
  children?: ReactNode;
  className?: string;
  url: string;
  projectId?: string;
  taskId?: string;
}>;

export function MessageFileAttachment({
  attachment,
  children,
  className,
  url,
  projectId,
  taskId,
}: MessageFileAttachmentProps) {
  const remoteFiles = useRemoteFiles();
  const client = useWorkbenchClient();
  const history = attachment.id.startsWith("history-");
  // 只交付当前任务和附件 ID。原件由宿主按任务引用导出，局域网访问者继续使用下载。
  const openOriginal =
    !remoteFiles && projectId && taskId && history
      ? () => {
          void client.openTaskAttachment(projectId, taskId, attachment.id).catch(notifyActionError);
        }
      : undefined;
  if (attachment.kind === "image") {
    return (
      <MessageImageAttachment
        name={attachment.name}
        thumbnail={history && attachment.size > 64 * 1024}
        url={url}
        {...(openOriginal && { openOriginal })}
      />
    );
  }
  if (attachment.kind === "directory") {
    return (
      <Attachment
        className={cn("h-12 max-w-64 pe-3 shadow-control", className)}
        data={{ ...attachment, previewUrl: "" }}
        data-message-attachment="directory"
      >
        {children ?? (
          <>
            <AttachmentPreview />
            <AttachmentInfo />
          </>
        )}
      </Attachment>
    );
  }
  const content = children ?? (
    <Attachment
      className="h-12 max-w-64 pe-3 shadow-control"
      data={{ ...attachment, previewUrl: url }}
    >
      <AttachmentPreview />
      <AttachmentInfo />
    </Attachment>
  );
  const kind = classifyMessageAttachment(attachment);
  // 大型历史文件的整份响应会阻塞 WebView，源码始终分段预览，其余文件在本机交给系统。
  const openLargeOriginal = attachment.size > 16 * 1024 * 1024 && openOriginal;
  if (kind === "pdf" && !openLargeOriginal) {
    return (
      <PdfAttachment
        {...(openOriginal && { onOpen: openOriginal })}
        wrapTrigger={(trigger) => (
          <LanDownloadContextMenu enabled={remoteFiles} name={attachment.name} url={url}>
            {trigger}
          </LanDownloadContextMenu>
        )}
        name={attachment.name}
        src={url}
        labels={{
          open: i18n.t("projectDialog.pdfOpen", { ns: "workbench" }),
          close: i18n.t("projectDialog.closePdfPreview", { ns: "workbench" }),
          unavailable: i18n.t("projectDialog.pdfUnavailable", { ns: "workbench" }),
        }}
        className={cn(
          "block max-w-full rounded-control text-left transition-opacity hover:opacity-90 focus-visible:shadow-focus",
          className,
        )}
      >
        {content}
      </PdfAttachment>
    );
  }
  // 大源码只按页预览，下载或系统打开仍走原来的授权入口。
  const markdown = /\.md$/iu.test(attachment.name);
  const triggerClassName = cn("block h-auto max-w-full rounded-control p-0 text-left", className);
  const card =
    (markdown || attachment.size > MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES) && kind === "source" ? (
      <MessageSourceAttachment
        size={attachment.size}
        fallback={
          openOriginal ? (
            <button className="truncate text-brand" type="button" onClick={openOriginal}>
              {i18n.t("timeline.openAttachment", { name: attachment.name, ns: "conversation" })}
            </button>
          ) : (
            <a className="truncate text-brand" href={url} download={attachment.name}>
              {i18n.t("timeline.downloadAttachment", { name: attachment.name, ns: "conversation" })}
            </a>
          )
        }
        name={attachment.name}
        triggerChildren={
          <LanDownloadContextMenu enabled={remoteFiles} name={attachment.name} url={url}>
            <span className="block max-w-full">{content}</span>
          </LanDownloadContextMenu>
        }
        triggerClassName={triggerClassName}
        url={url}
      />
    ) : openLargeOriginal ? (
      <button
        type="button"
        className={triggerClassName}
        aria-label={i18n.t("timeline.openAttachment", {
          name: attachment.name,
          ns: "conversation",
        })}
        onClick={openLargeOriginal}
      >
        {content}
      </button>
    ) : (
      <LanDownloadContextMenu enabled={remoteFiles} name={attachment.name} url={url}>
        <a
          aria-label={i18n.t("timeline.downloadAttachment", {
            name: attachment.name,
            ns: "conversation",
          })}
          className={cn(
            "block max-w-full rounded-control transition-opacity hover:opacity-90 focus-visible:shadow-focus",
            className,
          )}
          data-message-attachment={attachment.kind}
          download={attachment.name}
          href={url}
        >
          {content}
        </a>
      </LanDownloadContextMenu>
    );
  const sourceId = attachment.continuationSourceTaskId;
  if (!sourceId || !projectId) return card;
  return (
    <div className="flex flex-col items-start gap-1">
      {card}
      <Link
        {...getTaskRoute(projectRouteId(projectId, client.connectionId), sourceId)}
        className="text-caption text-muted-foreground underline-offset-2 hover:underline"
      >
        {i18n.language === "zh-CN" ? "打开来源任务" : "Open source task"}
      </Link>
    </div>
  );
}
