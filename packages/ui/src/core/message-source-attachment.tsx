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

const pageBytes = 128 * 1024;

export async function readSourcePage(
  url: string,
  size: number,
  page: number,
  signal: AbortSignal,
  file?: Blob,
) {
  const start = page * pageBytes;
  // 每页按 UTF-8 首字节归属字符，多取三字节覆盖跨页的四字节字符。
  const end = Math.min(start + pageBytes + 3, size);
  let bytes: Uint8Array;
  if (file) {
    bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  } else {
    const response = await fetch(url, {
      signal,
      credentials: "same-origin",
      headers: { Range: "bytes=" + String(start) + "-" + String(end - 1) },
    });
    if (
      response.status !== 206 ||
      response.headers.get("content-range") !==
        "bytes " + String(start) + "-" + String(end - 1) + "/" + String(size)
    ) {
      // 平台若忽略 Range，及时终止传输并保留原件入口，避免意外读取整个大文件。
      await response.body?.cancel();
      throw new Error("Invalid attachment range");
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (bytes.length !== end - start) throw new Error("Incomplete attachment range");
  let first = 0;
  let last = Math.min(bytes.length, pageBytes);
  const continuation = (i: number) => ((bytes[i] ?? 0) & 0xc0) === 0x80;
  if (start) while (first < 3 && continuation(first)) first++;
  while (last < bytes.length && continuation(last)) last++;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: start !== 0 }).decode(
    bytes.subarray(first, last),
  );
  if (text.includes("\0")) throw new Error("Binary attachment");
  return text;
}

export type MessageSourceAttachmentProps = Readonly<{
  fallback?: ReactNode;
  name: string;
  size: number;
  file?: Blob | undefined;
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
    previous: string;
    next: string;
  }>;
  readSource: (url: string, signal: AbortSignal) => Promise<string>;
}>;

export function MessageSourceAttachment({
  fallback,
  name,
  size,
  file,
  triggerChildren,
  triggerClassName,
  url,
  labels,
  readSource,
}: MessageSourceAttachmentProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [page, setPage] = useState(0);
  const paged = size > MAX_MESSAGE_SOURCE_ATTACHMENT_BYTES;
  const titleId = useId();
  const sourceQuery = useQuery({
    enabled: isOpen,
    // 仅在打开时读取；由调用端提供传输行为，并将取消信号贯穿请求。
    queryFn: ({ signal }) =>
      paged ? readSourcePage(url, size, page, signal, file) : readSource(url, signal),
    queryKey: ["task-attachment-source", url, size, isOpen ? page : null] as const,
    gcTime: paged ? 0 : 30_000,
    retry: false,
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
        {paged || sourceQuery.data === undefined ? (
          <section className="grid h-full min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] bg-raised">
            <header className="flex min-h-16 items-center gap-3 px-3 shadow-toolbar sm:px-4">
              <FileCode2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <DialogTitle className="min-w-0 flex-1 truncate text-body-small" id={titleId}>
                {name}
              </DialogTitle>
            </header>
            {paged && sourceQuery.data !== undefined ? (
              <div className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[minmax(0,1fr)_auto]">
                <pre key={page} className="overflow-auto p-4 text-body-small">
                  {sourceQuery.data}
                </pre>
                <div className="flex flex-wrap items-center justify-center gap-2 p-2">
                  <Button
                    disabled={!page}
                    onClick={() => {
                      setPage(page - 1);
                    }}
                  >
                    {labels.previous}
                  </Button>
                  <span aria-live="polite">
                    {page + 1} / {Math.ceil(size / pageBytes)}
                  </span>
                  <Button
                    disabled={(page + 1) * pageBytes >= size}
                    onClick={() => {
                      setPage(page + 1);
                    }}
                  >
                    {labels.next}
                  </Button>
                  {fallback}
                </div>
              </div>
            ) : (
              <div
                className={`flex min-h-0 flex-col items-center justify-center gap-2 text-body-small ${
                  sourceQuery.error === null ? "text-muted-foreground" : "text-danger"
                }`}
                role={sourceQuery.error === null ? "status" : "alert"}
              >
                {sourceQuery.error === null ? labels.loading : labels.error}
                {sourceQuery.error !== null ? fallback : null}
              </div>
            )}
          </section>
        ) : (
          <CodeBlock
            className="grid h-full min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] rounded-none bg-content shadow-none"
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
