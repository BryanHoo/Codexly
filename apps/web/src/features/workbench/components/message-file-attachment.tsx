import { MessageSourceAttachment } from "./message-source-attachment.js";
import { Link } from "@tanstack/react-router";
import { PdfAttachment } from "@codexly/ui/core/pdf-attachment";
import {
  classifyMessageAttachment,
  MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES,
} from "@codexly/frontend-core/project-file-reference";
import type { AgentMessageAttachment } from "@codexly/protocol";
import type { ReactNode } from "react";

import { i18n } from "../../../i18n/i18n.js";
import {
  Attachment,
  AttachmentInfo,
  AttachmentPreview,
} from "../../../shared/components/agent/attachments.js";
import { cn } from "../../../shared/lib/utils.js";
import { useIsLanAccess } from "../../access/access-context.js";
import { LanDownloadContextMenu } from "@codexly/workbench/views/lan-download-context-menu";

type MessageFileAttachmentProps = Readonly<{
  attachment: AgentMessageAttachment;
  children?: ReactNode;
  className?: string;
  url: string;
  projectId?: string;
}>;

export function MessageFileAttachment({
  attachment,
  children,
  className,
  url,
  projectId,
}: MessageFileAttachmentProps) {
  const isLanAccess = useIsLanAccess();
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
  if (kind === "pdf") {
    return (
      <PdfAttachment
        wrapTrigger={(trigger) => (
          <LanDownloadContextMenu enabled={isLanAccess} name={attachment.name} url={url}>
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
          <a className="truncate text-brand" href={url} download={attachment.name}>
            {i18n.t("timeline.downloadAttachment", { name: attachment.name, ns: "conversation" })}
          </a>
        }
        name={attachment.name}
        triggerChildren={
          <LanDownloadContextMenu enabled={isLanAccess} name={attachment.name} url={url}>
            <span className="block max-w-full">{content}</span>
          </LanDownloadContextMenu>
        }
        triggerClassName={triggerClassName}
        url={url}
      />
    ) : (
      <LanDownloadContextMenu enabled={isLanAccess} name={attachment.name} url={url}>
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
        {...(projectId === "temporary"
          ? { to: "/temporary/t/$taskId" as const, params: { taskId: sourceId } }
          : { to: "/p/$projectId/t/$taskId" as const, params: { projectId, taskId: sourceId } })}
        className="text-caption text-muted-foreground underline-offset-2 hover:underline"
      >
        {i18n.language === "zh-CN" ? "打开来源任务" : "Open source task"}
      </Link>
    </div>
  );
}
