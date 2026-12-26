import { useState, type ReactNode } from "react";
import { classifyMessageAttachment } from "@codexly/frontend-core/project-file-reference";

import { Button } from "../core/button.js";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "../core/dialog.js";
import { ImagePreview } from "../core/image-preview.js";
import {
  MessageSourceAttachment,
  readSourceAttachment,
} from "../core/message-source-attachment.js";
import { PdfPreview } from "../core/pdf-preview.js";
import {
  Attachment,
  AttachmentInfo,
  AttachmentPreview,
  AttachmentRemove,
  Attachments,
} from "./attachments.js";
import type { AgentTranslate } from "./locale.js";
import { usePromptInputAttachments, type PromptInputAttachment } from "./prompt-input-context.js";
import { PromptInputHeader } from "./prompt-input-controls.js";

const triggerClassName =
  "flex h-auto min-w-0 flex-1 items-center gap-1.5 rounded-control p-0 text-left text-label hover:opacity-80 focus-visible:shadow-focus";

export function ComposerAttachments({
  getHostUrl,
  t,
}: Readonly<{
  getHostUrl: (id: string) => string;
  t: AgentTranslate;
}>) {
  const { files, remove, disabled, restoringAttachments, cancelRestore } =
    usePromptInputAttachments();
  if (files.length === 0 && !restoringAttachments) return null;
  return (
    <PromptInputHeader className="flex-col items-start">
      {restoringAttachments && (
        <div className="flex w-full items-center justify-between gap-2 text-label text-muted-foreground">
          <span role="status">{t("workbench:composer.pastingAttachments")}</span>
          <Button
            type="button"
            variant="ghost"
            size="compact"
            onClick={(event) => {
              cancelRestore();
              event.currentTarget.form?.querySelector("textarea")?.focus();
            }}
          >
            {t("workbench:composer.cancelAttachmentPaste")}
          </Button>
        </div>
      )}
      <Attachments aria-label={t("workbench:composer.addedAttachments")}>
        {files.map((file) => {
          // 旧草稿和宿主选取的普通文件可能没有预览 URL，沿用当前平台的附件读取入口。
          const url = file.previewUrl || (file.source === "host" ? getHostUrl(file.id) : "");
          return (
            <Attachment
              key={file.id}
              data={file}
              onRemove={() => {
                remove(file.id);
              }}
            >
              <ComposerAttachmentTrigger file={file} t={t} url={url}>
                <AttachmentPreview />
                <AttachmentInfo />
              </ComposerAttachmentTrigger>
              <AttachmentRemove disabled={disabled} />
            </Attachment>
          );
        })}
      </Attachments>
    </PromptInputHeader>
  );
}

function ComposerAttachmentTrigger({
  children,
  file,
  t,
  url,
}: Readonly<{ children: ReactNode; file: PromptInputAttachment; t: AgentTranslate; url: string }>) {
  const [open, setOpen] = useState(false);
  if (file.kind === "directory") return children;
  const kind = classifyMessageAttachment(file);
  const { name } = file;
  const openLabel = t(
    kind === "image" ? "conversation:timeline.showImage" : "conversation:timeline.openAttachment",
    { name },
  );
  const download = url ? (
    <a className="rounded-control px-3 py-1 text-body-small text-brand" download={name} href={url}>
      {t("conversation:timeline.downloadAttachment", { name })}
    </a>
  ) : null;

  if (kind === "source" && url) {
    return (
      <MessageSourceAttachment
        size={file.size}
        file={file.source === "browser" ? file.file : undefined}
        name={name}
        url={url}
        triggerChildren={children}
        triggerClassName={triggerClassName}
        labels={{
          previous: t("conversation:timeline.previousPage"),
          next: t("conversation:timeline.nextPage"),
          open: openLabel,
          close: t("workbench:projectDialog.closeSource"),
          loading: t("workbench:projectDialog.loadingSource"),
          error: t("workbench:projectDialog.loadSourceError"),
          copy: t("conversation:agentComponents.copyCode"),
          copied: t("conversation:agentComponents.copiedCode"),
        }}
        fallback={download}
        readSource={async (src, signal) => {
          // 本机文件直接读取 File，宿主附件沿用现有的有界 UTF-8 读取。
          const source =
            file.source === "browser"
              ? new TextDecoder("utf-8", { fatal: true }).decode(await file.file.arrayBuffer())
              : await readSourceAttachment(src, signal);
          if (source.includes("\0")) throw new Error("Attachment contains binary data");
          return source;
        }}
      />
    );
  }

  // 本地 Blob 只在 MIME 为 PDF 时才交给 iframe；根据扩展名猜测的类型走下载。
  const isPdf = kind === "pdf" && url !== "" && file.mediaType === "application/pdf";
  const isImage = kind === "image" && url !== "";
  const closeKey = isImage ? "closeImagePreview" : isPdf ? "closePdfPreview" : "closeSource";
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger aria-label={openLabel} className={triggerClassName} type="button">
        {children}
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className={
          isImage || isPdf ? "h-[min(92dvh,54rem)] max-w-[72rem] overflow-hidden p-0" : undefined
        }
        closeLabel={t(`workbench:projectDialog.${closeKey}`)}
      >
        <section className="grid size-full grid-rows-[auto_minmax(0,1fr)] bg-raised">
          <header className="flex min-h-16 items-center gap-3 px-3 shadow-toolbar sm:px-4">
            <DialogTitle className="min-w-0 flex-1 truncate text-body-small">{name}</DialogTitle>
          </header>
          {open &&
            (isImage ? (
              <ImagePreview
                alt={name}
                src={url}
                labels={{
                  actualSize: t("common:imagePreview.actualSize"),
                  fit: t("common:imagePreview.fit"),
                  loadError: t("common:imagePreview.loadError"),
                  loading: t("common:imagePreview.loading"),
                  zoomIn: t("common:imagePreview.zoomIn"),
                  zoomOut: t("common:imagePreview.zoomOut"),
                }}
              />
            ) : isPdf ? (
              <PdfPreview
                name={name}
                src={url}
                labels={{
                  open: t("workbench:projectDialog.pdfOpen"),
                  unavailable: t("workbench:projectDialog.pdfUnavailable"),
                }}
              />
            ) : (
              <div className="flex flex-col items-start gap-2 px-3 py-4">
                <p className="text-body-small text-muted-foreground">
                  {t("workbench:projectDialog.loadSourceError")}
                </p>
                {download}
              </div>
            ))}
        </section>
      </DialogContent>
    </Dialog>
  );
}
