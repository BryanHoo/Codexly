import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";
import { Slot } from "radix-ui/slot";
import {
  lazy,
  Suspense,
  useContext,
  useId,
  useRef,
  useState,
  type ReactNode,
  type ReactElement,
  type HTMLAttributes,
  type RefAttributes,
} from "react";
import type { MessageFileReference } from "../agent/message.js";
import { HoverCard, HoverCardTrigger } from "./hover-card.js";
import { Button } from "./button.js";
import { MessageFilePreviewContext, type FilePreviewSource } from "./message-markdown-image.js";
import { TooltipLabel } from "./tooltip.js";

// 正文只保留轻量触发器，分页、源码渲染和浮窗布局在首次打开时加载。
const FilePreviewPanel = lazy(() => import("./message-file-preview-panel.js"));

type MessageFilePreviewProps = HTMLAttributes<HTMLElement> &
  RefAttributes<HTMLButtonElement> &
  Readonly<{
    children: ReactNode;
    enabled: boolean;
    reference: MessageFileReference;
    onOpen: (reference: MessageFileReference) => void;
    language: string | undefined;
  }>;

export function MessageFilePreview({
  children,
  enabled,
  reference,
  onOpen,
  language,
  className = "",
  ...triggerProps
}: MessageFilePreviewProps) {
  const source = useContext(MessageFilePreviewContext);
  const path = formatDisplayPath(reference.path);
  const trigger = (
    <Button
      variant="ghost"
      className={`markdown-file-reference cursor-pointer text-brand underline decoration-transparent underline-offset-2 transition-colors hover:text-brand-strong hover:decoration-current ${className}`}
      aria-description={path}
      data-file-reference="true"
      type="button"
    >
      {children}
    </Button>
  );
  const openFile = () => {
    onOpen(reference);
  };
  if (!enabled || source === null || classifyProjectFileReference(reference.path) !== "source") {
    return (
      <TooltipLabel {...triggerProps} tip={path} onClick={openFile}>
        {trigger}
      </TooltipLabel>
    );
  }
  return (
    <FilePreviewCard reference={reference} language={language} onOpen={openFile} source={source}>
      <Slot {...triggerProps}>{trigger}</Slot>
    </FilePreviewCard>
  );
}

function FilePreviewCard({
  children,
  reference,
  onOpen,
  language,
  source,
}: Readonly<{
  children: ReactElement;
  reference: MessageFileReference;
  onOpen: () => void;
  language: string | undefined;
  source: FilePreviewSource;
}>) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const triggerRef = useRef<HTMLAnchorElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const restoringFocus = useRef(false);
  const close = () => {
    setOpen(false);
  };
  const openFile = () => {
    close();
    onOpen();
  };
  const restoreFocus = () => {
    restoringFocus.current = true;
    triggerRef.current?.focus({ preventScroll: true });
    restoringFocus.current = false;
  };
  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={220} closeDelay={220}>
      <HoverCardTrigger
        asChild
        ref={triggerRef}
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        onPointerLeave={(event) => {
          if (event.currentTarget.matches(":focus-visible")) event.preventDefault();
        }}
        onFocus={(event) => {
          if (restoringFocus.current) event.preventDefault();
        }}
        onBlur={(event) => {
          if (event.relatedTarget === openButtonRef.current) event.preventDefault();
        }}
        onPointerUp={(event) => {
          // 原语会阻止触屏合成点击，在触摸释放时沿用直接打开文件的入口。
          if (event.pointerType === "touch") openFile();
        }}
        onClick={openFile}
        onKeyDown={(event) => {
          if (event.key === "Tab" && !event.shiftKey && openButtonRef.current !== null) {
            event.preventDefault();
            openButtonRef.current.focus();
          }
        }}
      >
        {children}
      </HoverCardTrigger>
      {open ? (
        <Suspense fallback={null}>
          <FilePreviewPanel
            reference={reference}
            source={source}
            language={language}
            panelId={panelId}
            openButtonRef={openButtonRef}
            onOpen={openFile}
            onClose={close}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
    </HoverCard>
  );
}
