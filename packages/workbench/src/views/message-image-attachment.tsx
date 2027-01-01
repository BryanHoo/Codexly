import { useId, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Download, ExternalLink } from "lucide-react";
import { MessageMarkdownImage } from "@codexly/ui/core/message-markdown-image";

import { useTranslation } from "react-i18next";
import { Button } from "@codexly/ui/core/button";
import { ImagePreview } from "./image-preview.js";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@codexly/ui/core/dialog";
import { useIsLanAccess } from "../access-context.js";
import { LanDownloadContextMenu } from "./lan-download-context-menu.js";

type MessageImageAttachmentProps = Readonly<{
  name: string;
  thumbnail?: boolean;
  openOriginal?: () => void;
  triggerChildren?: ReactNode;
  triggerClassName?: string;
  url: string;
}>;

export function MessageImageAttachment({
  name,
  thumbnail,
  openOriginal,
  triggerChildren,
  triggerClassName,
  url,
}: MessageImageAttachmentProps) {
  const { t } = useTranslation("conversation");
  const isLanAccess = useIsLanAccess();
  const [isOpen, setIsOpen] = useState(false);
  const titleId = useId();

  return (
    <Dialog onOpenChange={setIsOpen} open={isOpen}>
      <LanDownloadContextMenu enabled={isLanAccess} name={name} url={url}>
        <DialogTrigger asChild>
          <Button
            aria-label={t("timeline.showImage", { name })}
            className={
              triggerClassName ??
              "block cursor-zoom-in overflow-hidden bg-control shadow-control transition-opacity hover:opacity-90"
            }
            size={triggerChildren === undefined ? "thumbnail" : "embedded"}
            data-message-attachment="image"
            type="button"
            variant="ghost"
          >
            {triggerChildren ?? (
              // 历史图片只在进入可视区时读取和解码。
              <img
                alt={name}
                className="size-full object-cover"
                decoding="async"
                height={160}
                loading="lazy"
                src={thumbnail ? `${url}${url.includes("?") ? "&" : "?"}thumbnail=1` : url}
                width={160}
              />
            )}
          </Button>
        </DialogTrigger>
      </LanDownloadContextMenu>
      <DialogContent
        closeLabel={t("timeline.closeImagePreview")}
        aria-labelledby={titleId}
        className="h-[min(92dvh,54rem)] max-w-[72rem] overflow-hidden p-0"
        data-message-image-preview=""
      >
        <section className="grid size-full grid-rows-[auto_minmax(0,1fr)] bg-raised">
          <header className="flex min-h-16 items-center gap-3 px-3 shadow-toolbar sm:px-4">
            <DialogTitle className="min-w-0 flex-1 truncate text-body-small" id={titleId}>
              {name}
            </DialogTitle>
            {openOriginal && !isLanAccess && (
              <Button
                aria-label={t("timeline.openAttachment", { name })}
                className={triggerChildren === undefined ? undefined : "me-10"}
                onClick={openOriginal}
                size="icon"
                type="button"
                variant="ghost"
              >
                <ExternalLink aria-hidden="true" />
              </Button>
            )}
            {triggerChildren === undefined && (
              <Button asChild className="me-10" size="icon" variant="ghost">
                <a
                  href={url}
                  download={name}
                  aria-label={t("timeline.downloadAttachment", { name })}
                >
                  <Download aria-hidden="true" />
                </a>
              </Button>
            )}
          </header>
          <ImagePreview alt={name} src={url} />
        </section>
      </DialogContent>
    </Dialog>
  );
}

function renderImagePreview(image: ReactElement, url: string, name: string) {
  // 图片本身作为弹窗触发区；显式自适应宽高，避免基础按钮尺寸裁切或压缩正文图片。
  return (
    <MessageImageAttachment
      name={name}
      url={url}
      triggerChildren={image}
      triggerClassName="block h-auto w-full max-w-full cursor-zoom-in overflow-hidden rounded-surface p-0 hover:opacity-90 focus-visible:shadow-focus"
    />
  );
}

export function MessageMarkdownImageAttachment(props: ComponentProps<"img"> & { node?: unknown }) {
  const { t } = useTranslation("workbench");
  return (
    <MessageMarkdownImage
      {...props}
      renderPreview={renderImagePreview}
      unavailableLabel={t("composer.attachmentReadFailed")}
    />
  );
}
