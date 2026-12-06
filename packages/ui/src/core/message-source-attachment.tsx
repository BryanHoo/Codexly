import { TooltipLabel } from "./tooltip.js";
import { useQuery } from "@tanstack/react-query";
import { FileCode2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockHeader,
  CodeBlockTitle,
} from "../agent/code-block.js";
import { getCodeLanguage } from "../agent/code-languages.js";
import { Button } from "./button.js";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog.js";
import { MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES } from "@codexly/frontend-core/project-file-reference";

export async function readSourceAttachment(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok) {
    throw new Error(`Attachment request failed with HTTP ${String(response.status)}`);
  }
  const content = await response.arrayBuffer();
  if (content.byteLength > MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES) {
    throw new RangeError("Attachment is too large to preview");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(content);
}

export type MessageSourceAttachmentProps = Readonly<{
  fallback?: ReactNode;
  name: string;
  triggerChildren: ReactNode;
  triggerClassName: string;
  url: string;
  labels: Readonly<{
    open: string;
    close: string;
    loading: string;
    error: string;
    copy: string;
    copied: string;
  }>;
  readSource: (url: string, signal: AbortSignal) => Promise<string>;
}>;

export function MessageSourceAttachment({
  fallback,
  name,
  triggerChildren,
  triggerClassName,
  url,
  labels,
  readSource,
}: MessageSourceAttachmentProps) {
  const [isOpen, setIsOpen] = useState(false);
  const titleId = useId();
  const sourceQuery = useQuery({
    enabled: isOpen,
    // 仅在打开时读取；由调用端提供传输行为，并将取消信号贯穿请求。
    queryFn: ({ signal }) => readSource(url, signal),
    queryKey: ["task-attachment-source", url] as const,
    staleTime: 30_000,
  });

  return (
    <Dialog onOpenChange={setIsOpen} open={isOpen}>
      <DialogTrigger asChild>
        <Button
          aria-label={labels.open}
          className={triggerClassName}
          data-attachment-open="source"
          type="button"
          variant="ghost"
        >
          {triggerChildren}
        </Button>
      </DialogTrigger>
      <DialogContent
        closeLabel={labels.close}
        aria-labelledby={titleId}
        className="h-[min(82dvh,54rem)] max-w-[72rem] overflow-hidden p-0"
      >
        {sourceQuery.data === undefined ? (
          <section className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-raised">
            <header className="flex min-h-16 items-center gap-3 px-3 shadow-toolbar sm:px-4">
              <FileCode2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <DialogTitle className="min-w-0 flex-1 truncate text-body-small" id={titleId}>
                {name}
              </DialogTitle>
            </header>
            <div
              className={`flex min-h-0 flex-col items-center justify-center gap-2 text-body-small ${
                sourceQuery.error === null ? "text-muted-foreground" : "text-danger"
              }`}
              role={sourceQuery.error === null ? "status" : "alert"}
            >
              {sourceQuery.error === null ? labels.loading : labels.error}
              {sourceQuery.error !== null ? fallback : null}
            </div>
          </section>
        ) : (
          <CodeBlock
            className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] rounded-none bg-content shadow-none"
            code={sourceQuery.data}
            language={getCodeLanguage(name)}
            showLineNumbers
          >
            <CodeBlockHeader className="min-h-16 gap-3 bg-raised px-3 shadow-toolbar sm:px-4">
              <CodeBlockTitle className="min-w-0 flex-1">
                <FileCode2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <DialogTitle asChild>
                  <TooltipLabel tip={name}>
                    <h2 className="truncate text-body-small font-semibold" id={titleId}>
                      <CodeBlockFilename>{name}</CodeBlockFilename>
                    </h2>
                  </TooltipLabel>
                </DialogTitle>
              </CodeBlockTitle>
              <CodeBlockActions className="pr-12">
                <CodeBlockCopyButton labels={labels} />
              </CodeBlockActions>
            </CodeBlockHeader>
          </CodeBlock>
        )}
      </DialogContent>
    </Dialog>
  );
}
