import { ProjectDocumentLinksContext } from "@codexly/ui/core/project-document-links";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";
import { hostFilePath, isStandaloneHostPath } from "@codexly/frontend-core/host-path";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { useDocumentSaveGuard } from "@codexly/ui/core/document-navigation";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { SourceHeader, getFileName, type SourceHeaderProps } from "./project-source-header.js";
import { useRouter } from "@tanstack/react-router";
import {
  blockTextEditorNavigation,
  type TextEditorNavigation,
} from "@codexly/frontend-core/text-editor-navigation";
import {
  projectFileReadError,
  type TextFileEditorLabels,
} from "@codexly/frontend-core/text-file-editor";
import { useInlineTextFile } from "@codexly/ui/core/inline-text-file";
import { notifyActionError } from "../../notifications/action-notifications.js";
import { CopyFilePathButton, ProjectSourceError } from "@codexly/ui/core/project-source-error";
import { TextEditorNotice } from "@codexly/ui/core/text-editor-notice";
import { toast } from "@codexly/ui/core/notifications";
import { useQueryClient } from "@tanstack/react-query";
import { PdfPreview } from "@codexly/ui/core/pdf-preview";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  buildProjectPdfFileUrl,
  buildProjectImageFileUrl,
  buildProjectFileDownloadUrl,
} from "@codexly/client";
import type { ProjectSourceFile } from "@codexly/protocol";
import { Code2, Eye } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";

import type { CodexlyWorkbenchClient } from "../../projects/project-queries.js";
import {
  getMarkdownPreviewPreferenceStorage,
  readMarkdownPreviewPreference,
  writeMarkdownPreviewPreference,
} from "../markdown-preview-preference.js";
import { CodeBlock, CodeBlockCopyButton } from "../../../shared/components/agent/code-block.js";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import type { MessageFileReference } from "../../../shared/components/agent/message.js";
import { getCodeLanguage } from "../../../shared/components/agent/code-languages.js";
import { Button } from "../../../shared/components/core/button.js";
import { ImagePreview } from "../../../shared/components/core/image-preview.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import { useTranslation } from "../../../i18n/i18n.js";
import { useIsLanAccess } from "../../access/access-context.js";

export { getCodeLanguage } from "../../../shared/components/agent/code-languages.js";

type ProjectSourcePanelProps = Readonly<{
  client: CodexlyWorkbenchClient;
  onClose?: () => void;
  onOpenProjectFile?: ((path: string) => void) | undefined;
  onOpenDiff?: (() => void) | undefined;
  previewKind: "image" | "source" | "pdf";
  projectId: string;
  reference: MessageFileReference;
  rootPath?: string | undefined;
}>;

const SOURCE_LOAD_MORE_THRESHOLD_PX = 400;

type SourceScrollMetrics = Readonly<{
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
}>;

export function shouldLoadNextSourcePage(metrics: SourceScrollMetrics): boolean {
  return (
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= SOURCE_LOAD_MORE_THRESHOLD_PX
  );
}

export function getNextSourceCursor(
  lastPage: ProjectSourceFile,
  lastPageParam: number | undefined,
): number | undefined {
  return lastPage.nextCursor === null || lastPage.nextCursor === lastPageParam
    ? undefined
    : lastPage.nextCursor;
}

export function mergeProjectSourcePages(
  pages: readonly ProjectSourceFile[],
): ProjectSourceFile | undefined {
  const firstPage = pages[0];
  const lastPage = pages.at(-1);
  if (firstPage === undefined || lastPage === undefined) return undefined;
  return {
    content: pages.map((page) => page.content).join(""),
    nextCursor: lastPage.nextCursor,
    path: firstPage.path,
  };
}

export function ProjectSourcePanel({
  client,
  onClose,
  onOpenProjectFile,
  onOpenDiff,
  previewKind,
  projectId,
  reference,
  rootPath,
}: ProjectSourcePanelProps) {
  const { t } = useTranslation("workbench");
  const isLanAccess = useIsLanAccess();
  const queryClient = useQueryClient();
  const router = useRouter({ warn: false }) as { history: TextEditorNavigation } | undefined;
  const contentRef = useRef<HTMLElement>(null);
  const [preferMarkdownPreview, setPreferMarkdownPreview] = useState(() =>
    readMarkdownPreviewPreference(getMarkdownPreviewPreferenceStorage()),
  );
  const editorLabels = useMemo(
    () => t("textEditor", { returnObjects: true }) as TextFileEditorLabels,
    [t],
  );
  const editorEnabled =
    previewKind === "source" && (rootPath !== undefined || isStandaloneHostPath(reference.path));
  const editor = useInlineTextFile({
    enabled: editorEnabled,
    labels: editorLabels,
    fileKey: JSON.stringify([projectId, rootPath, reference.path]),
    scope: client,
    lineNumber: reference.lineNumber,
    read: (signal) => client.readProjectTextFile(projectId, rootPath, reference.path, { signal }),
    checkRevision: (signal) =>
      client.readProjectTextFileRevision(projectId, rootPath, reference.path, { signal }),
    save: (input) => client.saveProjectTextFile(projectId, rootPath, input),
    notify: (result) => {
      // 加载问题由只读预览结果统一提示，避免尚未读取内容就承诺可查看。
      if (result === "load-error" || result === "capacity") return;
      const labels = t("textEditor", { returnObjects: true }) as TextFileEditorLabels;
      const message =
        result === "saved"
          ? labels.saved
          : result === "conflict"
            ? labels.conflict
            : result === "input-limit"
              ? labels.inputLimit
              : labels.saveError;
      // 仅显示文件名，与提示使用同一段文字，只有宽度不足时才换行，长文件名也不会撑破提示。
      const text = `${getFileName(reference.path)} ${message}`;
      if (result === "saved") toast.success(text);
      else toast.error(text);
    },
    onSaved: () => {
      // 只刷新当前文件与根目录状态，不触发聊天或整个项目的重新加载。
      void queryClient.invalidateQueries({
        queryKey: ["projects", projectId],
        predicate: (query) =>
          query.queryKey.includes(rootPath) &&
          ((query.queryKey.includes("source-file") && query.queryKey.at(-1) === reference.path) ||
            query.queryKey.some(
              (part) => typeof part === "string" && part.startsWith("git-status"),
            )),
      });
    },
  });
  // 可编辑文件只使用共享会话的全文；确认不能编辑或读取失败后才启用分页预览。
  const workspaceManaged = useDocumentSaveGuard(editor);
  const usePagedSource = previewKind === "source" && (!editorEnabled || editor.fallback);
  const sourceQuery = useInfiniteQuery({
    enabled: usePagedSource,
    getNextPageParam: (
      lastPage: ProjectSourceFile,
      _pages: ProjectSourceFile[],
      lastPageParam: number | undefined,
    ) => getNextSourceCursor(lastPage, lastPageParam),
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ pageParam, signal }): Promise<ProjectSourceFile> =>
      client.readProjectSourceFile(projectId, rootPath, reference.path, pageParam, { signal }),
    queryKey: ["projects", projectId, rootPath ?? null, "source-file", reference.path] as const,
    staleTime: 30_000,
  });
  const sourcePages = usePagedSource ? sourceQuery.data?.pages : undefined;
  const fetchNextSourcePage = sourceQuery.fetchNextPage;
  const hasNextSourcePage = sourceQuery.hasNextPage;
  const isFetchingNextSourcePage = sourceQuery.isFetchingNextPage;
  const sourceData = useMemo(
    () => (sourcePages === undefined ? undefined : mergeProjectSourcePages(sourcePages)),
    [sourcePages],
  );
  const sourcePath = editor.path ?? sourceData?.path ?? reference.path;
  const readError = projectFileReadError(sourceQuery.error, editorLabels);
  const fileName = getFileName(sourcePath);
  const runAfterConfirm = editor.runAfterConfirm;
  const documentLinks = useMemo(
    () => ({
      sourcePath: hostFilePath(rootPath, sourcePath) ?? sourcePath,
      openFile: (target: { path: string; lineNumber: number | null }) => {
        // 统一复用文件类型分类与宿主打开接口；仅点击后执行，无预读或后台请求。
        if (classifyProjectFileReference(target.path) === "system") {
          if (isLanAccess) {
            // 远程设备无法调用宿主的桌面应用，沿用文件菜单的受控下载入口。
            const link = document.createElement("a");
            link.href = buildProjectFileDownloadUrl("", projectId, target.path, rootPath);
            link.download = getFileName(target.path);
            link.click();
            return;
          }
          void client
            .openProject(projectId, rootPath, { appId: "system-default", path: target.path })
            .catch(notifyActionError);
        } else if (onOpenProjectFile) {
          runAfterConfirm(() => {
            onOpenProjectFile(target.path);
          });
        }
      },
    }),
    [sourcePath, rootPath, client, projectId, onOpenProjectFile, runAfterConfirm, isLanAccess],
  );

  const imageUrl = buildProjectImageFileUrl("", projectId, reference.path, rootPath);
  const sourceLanguage = getCodeLanguage(sourcePath);
  const isMarkdown = sourceLanguage === "markdown" || sourceLanguage === "mdx";
  const canRenderMarkdown = isMarkdown && (editor.ready || sourceData?.nextCursor === null);
  const showRenderedMarkdown = canRenderMarkdown && preferMarkdownPreview;
  const getEditorContent = editor.getContent;
  const sourceContent = useMemo(
    () => (editor.ready && showRenderedMarkdown ? getEditorContent() : (sourceData?.content ?? "")),
    [editor.ready, getEditorContent, showRenderedMarkdown, sourceData],
  );

  const editorRef = useRef(editor);
  editorRef.current = editor;
  useEffect(() => {
    if (router && !workspaceManaged)
      return blockTextEditorNavigation(
        router.history,
        () => editorRef.current.hasUnsavedChanges(),
        () => Promise.resolve(editorRef.current.requestClose()),
      );
  }, [router, workspaceManaged]);
  const handleHighlightedLineUnavailable = useCallback(() => {
    // 只在源码尚未覆盖目标行时补页；离屏节点由共享虚拟列表负责定位。
    if (usePagedSource && hasNextSourcePage && !isFetchingNextSourcePage) {
      void fetchNextSourcePage();
    }
  }, [fetchNextSourcePage, hasNextSourcePage, isFetchingNextSourcePage, usePagedSource]);
  const sourceStatus: SourceHeaderProps["sourceStatus"] =
    sourceData === undefined
      ? null
      : isFetchingNextSourcePage
        ? "loading"
        : sourceQuery.isFetchNextPageError
          ? "error"
          : hasNextSourcePage
            ? "partial"
            : null;
  const headerProps = {
    // 原生 PDF 和图片查看器没有可供应用解析的错误正文，始终保留路径入口。
    actions:
      previewKind === "source" ? null : (
        <CopyFilePathButton path={documentLinks.sourcePath} language={editorLabels.language} />
      ),
    lineNumber: reference.lineNumber,
    ...(onClose === undefined
      ? {}
      : {
          onClose: () => {
            editor.runAfterConfirm(onClose);
          },
        }),
    ...(onOpenDiff === undefined
      ? {}
      : {
          onOpenDiff: () => {
            onOpenDiff();
          },
        }),
    previewKind,
    sourcePath,
    sourceStatus,
  };
  const handleSourceScroll = (event: UIEvent<HTMLElement>) => {
    if (!usePagedSource || editor.ready || !hasNextSourcePage || isFetchingNextSourcePage) {
      return;
    }
    const scrollTarget = event.target;
    if (!(scrollTarget instanceof HTMLElement) || !shouldLoadNextSourcePage(scrollTarget)) return;
    void fetchNextSourcePage();
  };
  const updateMarkdownPreviewPreference = (preview: boolean) => {
    setPreferMarkdownPreview(preview);
    writeMarkdownPreviewPreference(preview, getMarkdownPreviewPreferenceStorage());
  };

  return (
    <section
      aria-label={formatDisplayPath(sourcePath)}
      className="file-theme flex h-full min-h-0 flex-col bg-raised"
      onScrollCapture={handleSourceScroll}
      ref={contentRef}
    >
      {editor.closeElement}
      {editor.conflictElement}
      <TextEditorNotice
        key={sourcePath}
        kind={usePagedSource && sourceData === undefined ? null : editor.noticeKind}
        labels={editorLabels}
        onRetryEdit={editor.retryEdit}
        onRetrySave={editor.retrySave}
        onDismiss={editor.dismissNotice}
        onDiscard={editor.discardChanges}
        onCompare={editor.compareWithDisk}
        busy={editor.retrying || editor.saving}
      />
      <div className="min-h-0 flex-1">
        {previewKind === "pdf" ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader {...headerProps} />
            <PdfPreview
              name={fileName}
              src={buildProjectPdfFileUrl("", projectId, reference.path, rootPath)}
              labels={{
                open: t("projectDialog.pdfOpen"),
                unavailable: t("projectDialog.pdfUnavailable"),
              }}
            />
          </div>
        ) : previewKind === "image" ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader {...headerProps} />
            <ImagePreview alt={fileName} src={imageUrl} />
          </div>
        ) : editor.ready && !showRenderedMarkdown ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader
              {...headerProps}
              sourceStatus={null}
              actions={
                <>
                  {isMarkdown ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-label={t("projectDialog.previewMarkdown")}
                          onClick={() => {
                            updateMarkdownPreviewPreference(true);
                          }}
                          size="icon-sm"
                          variant="ghost"
                        >
                          <Eye className="size-3.5" aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{t("projectDialog.previewMarkdown")}</TooltipContent>
                    </Tooltip>
                  ) : null}
                  <CodeBlockCopyButton getText={editor.getContent} />
                </>
              }
            />
            {editor.element}
          </div>
        ) : editor.loading ||
          (!editor.ready && sourceData === undefined && sourceQuery.isPending) ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
            <SourceHeader {...headerProps} />
            <LoadingSkeleton
              variant="code"
              className="min-h-48 overflow-hidden px-5 py-4"
              label={t("projectDialog.loadingSource")}
            />
          </div>
        ) : !editor.ready && sourceData === undefined && sourceQuery.error !== null ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
            <SourceHeader {...headerProps} />
            {isLanAccess && !readError ? (
              // 未知扩展名仍可尝试文本预览；实际不可预览时提供下载，不把格式限制当作错误。
              <div
                className="flex min-h-48 flex-col items-center justify-center gap-3 px-4 text-center text-body-small text-muted-foreground"
                role="status"
              >
                <p>{t("openMenu.remoteFileTitle")}</p>
                <p className="max-w-md">{t("openMenu.remoteFileDescription")}</p>
                <Button asChild variant="outline" size="sm">
                  <a
                    download={fileName}
                    href={buildProjectFileDownloadUrl("", projectId, reference.path, rootPath)}
                  >
                    {t("openMenu.download")}
                  </a>
                </Button>
              </div>
            ) : (
              <ProjectSourceError
                message={readError ?? t("projectDialog.loadSourceError")}
                language={editorLabels.language}
                path={documentLinks.sourcePath}
                retryLabel={t("actions.retry", { ns: "common" })}
                {...(readError ? {} : { onRetry: () => void sourceQuery.refetch() })}
              />
            )}
          </div>
        ) : showRenderedMarkdown ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader
              {...headerProps}
              actions={
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={t("projectDialog.showRawContent")}
                      onClick={() => {
                        updateMarkdownPreviewPreference(false);
                      }}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Code2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("projectDialog.showRawContent")}</TooltipContent>
                </Tooltip>
              }
            />
            <div className="file-markdown min-h-0 overflow-auto px-5 py-4 sm:px-8 sm:py-6">
              <ProjectDocumentLinksContext.Provider value={documentLinks}>
                <LazyMessageResponse className="mx-auto max-w-4xl">
                  {sourceContent}
                </LazyMessageResponse>
              </ProjectDocumentLinksContext.Provider>
            </div>
          </div>
        ) : (
          <CodeBlock
            className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] rounded-none bg-content shadow-none"
            code={sourceContent}
            highlightedLine={reference.lineNumber}
            onHighlightedLineUnavailable={handleHighlightedLineUnavailable}
            language={sourceLanguage}
            showLineNumbers
          >
            <SourceHeader
              {...headerProps}
              actions={
                <>
                  {canRenderMarkdown ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-label={t("projectDialog.previewMarkdown")}
                          onClick={() => {
                            updateMarkdownPreviewPreference(true);
                          }}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <Eye className="size-3.5" aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{t("projectDialog.previewMarkdown")}</TooltipContent>
                    </Tooltip>
                  ) : null}
                  <CodeBlockCopyButton />
                </>
              }
            />
          </CodeBlock>
        )}
      </div>
    </section>
  );
}
