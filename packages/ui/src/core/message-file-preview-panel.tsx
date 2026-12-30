import {
  projectFileReadError,
  projectSourceChinese,
  projectSourceEnglish,
  textFileEditorChinese,
  textFileEditorEnglish,
} from "@codexly/frontend-core/text-file-editor";
import { resolveChatFilePath } from "@codexly/frontend-core/project-file-reference";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowUpRight, FileCode2 } from "lucide-react";
import { HoverCardContent } from "./hover-card.js";
import { useId, useMemo, type RefObject } from "react";
import { CodeBlockContent } from "../agent/code-block-content.js";
import { tokenizeCode } from "../agent/code-tokenizer.js";
import { getCodeLanguage } from "../agent/code-languages.js";
import type { MessageFileReference } from "../agent/message.js";
import { Button } from "./button.js";
import { CodeBlock, CodeBlockHeader, CodeBlockTitle } from "./code-block.js";
import { LoadingSkeleton } from "./loading-skeleton.js";
import { ProjectSourceError } from "./project-source-error.js";
import { TooltipLabel } from "./tooltip.js";
import type { FilePreviewSource } from "./message-markdown-image.js";

type PreviewLabels = typeof projectSourceChinese &
  Readonly<{
    fileNotFound: string;
    language: "zh" | "en";
    retry: string;
  }>;

function FilePreviewBody({
  reference,
  source,
  labels,
  openButtonRef,
}: Readonly<{
  reference: MessageFileReference;
  source: FilePreviewSource;
  labels: PreviewLabels;
  openButtonRef: RefObject<HTMLButtonElement | null>;
}>) {
  const { projectId, taskId, rootPath, read } = source;
  const { path, lineNumber } = reference;
  const query = useInfiniteQuery({
    queryKey: [
      "projects",
      projectId,
      taskId ?? null,
      rootPath ?? null,
      "chat-file-preview",
      path,
      !!reference.lookup,
    ],
    initialPageParam: undefined as { path: string; cursor: number } | undefined,
    queryFn: async ({ pageParam, signal }) => {
      // 缩写只在预览首屏查索引，后续分页和重试沿用同一路径，避免拼接不同文件的内容。
      let target = pageParam?.path ?? path;
      if (!pageParam && reference.lookup && rootPath !== undefined) {
        target = await resolveChatFilePath(path, rootPath, (query) =>
          source.search(rootPath, query, signal),
        ).catch(() => path);
        signal.throwIfAborted();
      }
      const page = await read(target, pageParam?.cursor, signal);
      return { content: page.content, nextCursor: page.nextCursor, path: target };
    },
    getNextPageParam: (page, _pages, previous) =>
      page.nextCursor !== null && page.nextCursor > (previous?.cursor ?? 0)
        ? { path: page.path, cursor: page.nextCursor }
        : undefined,
    gcTime: 30_000,
    staleTime: 30_000,
    retry: false,
  });
  const pages = useMemo(
    () => query.data?.pages.map((page, index) => ({ code: page.content, key: index })),
    [query.data],
  );
  const loadMore = () => {
    if (query.hasNextPage && !query.isFetching && !query.isFetchNextPageError) {
      void query.fetchNextPage({ cancelRefetch: false });
    }
  };

  if (query.isPending) {
    return (
      <LoadingSkeleton
        className="min-h-0 overflow-hidden rounded-control bg-control px-3 py-2"
        label={labels.loadingSource}
        variant="code"
      />
    );
  }
  const readError = projectFileReadError(query.error, labels);
  const sourceError = query.isError ? (
    <ProjectSourceError
      compact
      language={labels.language}
      message={
        readError ??
        (query.isFetchNextPageError ? labels.loadMoreSourceError : labels.loadSourceError)
      }
      retryLabel={labels.retry}
      {...(readError
        ? {}
        : {
            onRetry: () => {
              // 重试恢复正文时按钮会卸载，先把焦点留在当前预览的工具栏。
              openButtonRef.current?.focus({ preventScroll: true });
              if (query.isFetchNextPageError) void query.fetchNextPage({ cancelRefetch: false });
              else void query.refetch({ cancelRefetch: false });
            },
          })}
    />
  ) : null;
  if (pages === undefined) return sourceError;
  return (
    <>
      <CodeBlock
        className="file-theme min-h-0 rounded-control"
        style={{ maxHeight: "min(18rem, 40dvh)" }}
        size="sm"
      >
        <CodeBlockContent
          className="flex-1"
          style={{ overscrollBehavior: "none" }}
          data-file-preview-scroll=""
          highlightedLine={lineNumber}
          language={getCodeLanguage(path)}
          onHighlightedLineUnavailable={loadMore}
          onScroll={({ currentTarget }) => {
            // 滚到已有内容末尾才补页，普通悬停只读首屏，行号落在后续页时顺序补齐。
            if (
              currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight <
              144
            )
              loadMore();
          }}
          pages={pages}
          tokenizeCode={tokenizeCode}
          showLineNumbers
          tabIndex={-1}
        />
      </CodeBlock>
      {query.isFetchingNextPage ? (
        <span className="px-1 text-caption text-muted-foreground" role="status">
          {labels.loadingMoreSource}
        </span>
      ) : (
        sourceError
      )}
    </>
  );
}

export default function FilePreviewPanel({
  reference,
  source,
  language,
  panelId,
  openButtonRef,
  onOpen,
  onClose,
  restoreFocus,
}: Readonly<{
  reference: MessageFileReference;
  source: FilePreviewSource;
  language: string | undefined;
  panelId: string;
  openButtonRef: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
  onClose: () => void;
  restoreFocus: () => void;
}>) {
  const titleId = useId();
  const chinese = language !== "en";
  const labels: PreviewLabels = {
    ...(chinese ? projectSourceChinese : projectSourceEnglish),
    language: chinese ? "zh" : "en",
    fileNotFound: (chinese ? textFileEditorChinese : textFileEditorEnglish).fileNotFound,
    retry: chinese ? "重试" : "Retry",
  };
  const openLabel = chinese ? "在文件面板打开" : "Open in file panel";
  const path = formatDisplayPath(reference.path);
  const directoryEnd = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const filename = path.slice(directoryEnd + 1);

  return (
    <HoverCardContent
      align="start"
      collisionPadding={10}
      hideWhenDetached
      id={panelId}
      aria-labelledby={titleId}
      role="region"
      className="flex flex-col gap-2 overflow-y-auto p-2"
      style={{
        width: "min(36rem, calc(100vw - 1.25rem))",
        maxHeight: "var(--radix-hover-card-content-available-height)",
      }}
      onEscapeKeyDown={() => {
        if (document.getElementById(panelId)?.contains(document.activeElement)) restoreFocus();
        onClose();
      }}
      onPointerLeave={(event) => {
        if (event.currentTarget.contains(document.activeElement)) event.preventDefault();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        // HoverCard 的内容不在页面 Tab 顺序中，按源码和恢复操作的实际顺序移动焦点。
        const stops = [
          openButtonRef.current,
          event.currentTarget.querySelector<HTMLElement>("[data-file-preview-scroll]"),
          event.currentTarget.querySelector<HTMLButtonElement>(
            "[data-project-source-error] button",
          ),
        ].filter((element) => element !== null);
        const next =
          stops[stops.findIndex((element) => element === event.target) + (event.shiftKey ? -1 : 1)];
        if (next) {
          event.preventDefault();
          next.focus();
        } else {
          restoreFocus();
          onClose();
          if (event.shiftKey) event.preventDefault();
        }
      }}
    >
      <CodeBlockHeader className="gap-2 border-0 bg-transparent px-1 py-0">
        <FileCode2 className="size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <CodeBlockTitle className="flex items-baseline gap-2 text-foreground">
            <span className="truncate" id={titleId}>
              {filename}
            </span>
            {reference.lineNumber === null ? null : (
              <span className="shrink-0 text-caption font-normal tabular-nums text-muted-foreground">
                {chinese
                  ? `第 ${String(reference.lineNumber)} 行`
                  : `Line ${String(reference.lineNumber)}`}
              </span>
            )}
          </CodeBlockTitle>
          {directoryEnd >= 0 ? (
            <p className="truncate text-caption text-muted-foreground">
              {path.slice(0, directoryEnd || 1)}
            </p>
          ) : null}
        </div>
        <TooltipLabel tip={openLabel}>
          <Button
            aria-label={openLabel}
            variant="ghost"
            size="icon-toolbar"
            onClick={onOpen}
            ref={openButtonRef}
            type="button"
          >
            <ArrowUpRight aria-hidden="true" />
          </Button>
        </TooltipLabel>
      </CodeBlockHeader>
      <FilePreviewBody
        reference={reference}
        source={source}
        labels={labels}
        openButtonRef={openButtonRef}
      />
    </HoverCardContent>
  );
}
