import { useWorkbenchClient } from "./project-context-state.js";
import { documentResourceId } from "@codexly/frontend-core/document-presentation";
import { ProjectDocumentLinksContext } from "@codexly/ui/core/project-document-links";
import { classifyProjectFileReference } from "@codexly/frontend-core/project-file-reference";
import { hostFilePath, isStandaloneHostPath } from "@codexly/frontend-core/host-path";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { useDocumentSaveGuard } from "@codexly/ui/core/document-navigation";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { SourceHeader, getFileName, type SourceHeaderProps } from "./project-source-header.js";
import {
  blockTextEditorNavigation,
  type TextEditorNavigation,
} from "@codexly/frontend-core/text-editor-navigation";
import {
  projectFileReadError,
  type TextFileEditorLabels,
} from "@codexly/frontend-core/text-file-editor";
import { useInlineTextFile } from "@codexly/ui/core/inline-text-file";
import { notifyActionError } from "../action-notifications.js";
import { CopyFilePathButton, ProjectSourceError } from "@codexly/ui/core/project-source-error";
import { TextEditorNotice } from "@codexly/ui/core/text-editor-notice";
import { toast } from "@codexly/ui/core/notifications";
import { useQueryClient } from "@tanstack/react-query";
import { PdfPreview } from "@codexly/ui/core/pdf-preview";
import { useInfiniteQuery } from "@tanstack/react-query";
import { buildProjectFileDownloadUrl, type CodexlyClient } from "@codexly/client";
import type { ProjectSourceFile } from "@codexly/protocol";
import { Code2, Eye } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";

import {
  readMarkdownPreviewPreference,
  writeMarkdownPreviewPreference,
} from "../markdown-preview-preference.js";
import { CodeBlock, CodeBlockCopyButton } from "./code-block.js";
import type { MessageFileReference } from "@codexly/ui/agent/message";
import { getCodeLanguage } from "@codexly/ui/agent/code-languages";
import { Button } from "@codexly/ui/core/button";
import { ImagePreview } from "./image-preview.js";
import { TooltipLabel } from "@codexly/ui/core/tooltip";
import { useTranslation } from "react-i18next";
import { useRouter } from "@tanstack/react-router";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { LazyMessageResponse } from "./lazy-message-response.js";
import { useRemoteFiles } from "../access-context.js";
import { nativeFileWindow } from "../project-file-popup.js";
import { openProjectPath } from "../open-project-path.js";

export type ProjectSourcePanelProps = Readonly<{
  client: Pick<
    CodexlyClient,
    | "getProjectImageFileUrl"
    | "getProjectPdfFileUrl"
    | "openProject"
    | "readProjectSourceFile"
    | "readProjectTextFile"
    | "readProjectTextFileRevision"
    | "saveProjectTextFile"
  >;
  onClose?: () => void;
  onOpenProjectFile?: ((path: string) => void) | undefined;
  onOpenDiff?: (() => void) | undefined;
  previewKind: "image" | "source" | "pdf";
  projectId: string;
  reference: MessageFileReference;
  rootPath?: string | undefined;
  taskId?: string | undefined;
}>;

import {
  projectSourceQueryKey,
  getNextSourceCursor,
  shouldLoadNextSourcePage,
} from "@codexly/frontend-core/project-source-pages";

export function ProjectSourcePanel({
  client,
  onClose,
  onOpenProjectFile,
  onOpenDiff,
  previewKind,
  projectId,
  reference,
  rootPath,
  taskId,
}: ProjectSourcePanelProps) {
  const router = useRouter({ warn: false }) as { history: TextEditorNavigation } | undefined;
  const history = router?.history;
  const storage = getDevicePreferenceStorage();
  const remoteFiles = useRemoteFiles();
  const resourceClient = useWorkbenchClient();
  const { t } = useTranslation("workbench");
  const queryClient = useQueryClient();
  const [preferMarkdownPreview, setPreferMarkdownPreview] = useState(() =>
    readMarkdownPreviewPreference(storage),
  );
  const editorLabels = useMemo(
    () => t("textEditor", { returnObjects: true }) as TextFileEditorLabels,
    [t],
  );
  const editorEnabled =
    previewKind === "source" &&
    (taskId !== undefined || rootPath !== undefined || isStandaloneHostPath(reference.path));
  const editor = useInlineTextFile({
    enabled: editorEnabled,
    labels: editorLabels,
    fileKey: documentResourceId("source", reference.path, projectId, rootPath, taskId),
    scope: client,
    ...(nativeFileWindow && { registerCloseGuard: nativeFileWindow.registerCloseGuard }),
    lineNumber: reference.lineNumber,
    read: (signal) =>
      client.readProjectTextFile(projectId, rootPath, reference.path, { signal, taskId }),
    checkRevision: (signal) =>
      client.readProjectTextFileRevision(projectId, rootPath, reference.path, { signal, taskId }),
    save: (input) => client.saveProjectTextFile(projectId, rootPath, input, { taskId }),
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
      client.readProjectSourceFile(projectId, rootPath, reference.path, pageParam, {
        signal,
        taskId,
      }),
    queryKey: projectSourceQueryKey(projectId, taskId, rootPath, reference.path),
    staleTime: 30_000,
  });
  const sourcePages = usePagedSource ? sourceQuery.data?.pages : undefined;
  const fetchNextSourcePage = sourceQuery.fetchNextPage;
  const hasNextSourcePage = sourceQuery.hasNextPage;
  const isFetchingNextSourcePage = sourceQuery.isFetchingNextPage;
  const sourcePageParams = sourceQuery.data?.pageParams;
  const sourceCodePages = useMemo(
    () =>
      sourcePages?.map((page, index) => ({
        code: page.content,
        key: `${String(index)}:${JSON.stringify(sourcePageParams?.[index] ?? "initial")}`,
      })) ?? [],
    [sourcePageParams, sourcePages],
  );
  const firstSourcePage = sourcePages?.[0];
  const lastSourcePage = sourcePages?.at(-1);
  const sourcePath = editor.path ?? firstSourcePage?.path ?? reference.path;
  const readError = projectFileReadError(sourceQuery.error, editorLabels);
  const fileName = getFileName(sourcePath);
  const runAfterConfirm = editor.runAfterConfirm;
  const openSystemFile = useCallback(
    (path: string) => {
      void openProjectPath(client, {
        remoteFiles,
        projectId,
        ...(rootPath === undefined ? {} : { rootPath }),
        request: {
          appId: "system-default",
          path,
          ...(taskId === undefined ? {} : { taskId }),
        },
      }).catch(notifyActionError);
    },
    [client, remoteFiles, projectId, rootPath, taskId],
  );
  const documentLinks = useMemo(
    () => ({
      sourcePath: hostFilePath(rootPath, sourcePath) ?? sourcePath,
      openFile: (target: { path: string; lineNumber: number | null }) => {
        // 统一复用文件类型分类与宿主打开接口；仅点击后执行，无预读或后台请求。
        if (classifyProjectFileReference(target.path) === "system") {
          openSystemFile(target.path);
        } else if (onOpenProjectFile) {
          runAfterConfirm(() => {
            onOpenProjectFile(target.path);
          });
        }
      },
    }),
    [sourcePath, rootPath, openSystemFile, onOpenProjectFile, runAfterConfirm],
  );

  const sourceLanguage = getCodeLanguage(sourcePath);
  const isMarkdown = sourceLanguage === "markdown" || sourceLanguage === "mdx";
  const canRenderMarkdown = isMarkdown && (editor.ready || lastSourcePage?.nextCursor === null);
  const showRenderedMarkdown = canRenderMarkdown && preferMarkdownPreview;
  const getEditorContent = editor.getContent;
  const sourceContent = useMemo(() => {
    if (!showRenderedMarkdown) return "";
    if (editor.ready) return getEditorContent();
    return sourcePages?.map((page) => page.content).join("") ?? "";
  }, [editor.ready, getEditorContent, showRenderedMarkdown, sourcePages]);

  const editorRef = useRef(editor);
  editorRef.current = editor;
  useEffect(() => {
    if (history && !workspaceManaged)
      return blockTextEditorNavigation(
        history,
        () => editorRef.current.hasUnsavedChanges(),
        () => Promise.resolve(editorRef.current.requestClose()),
      );
  }, [history, workspaceManaged]);
  const handleHighlightedLineUnavailable = useCallback(() => {
    // 只在源码尚未覆盖目标行时补页；离屏节点由共享虚拟列表负责定位。
    if (usePagedSource && hasNextSourcePage && !isFetchingNextSourcePage) {
      void fetchNextSourcePage();
    }
  }, [fetchNextSourcePage, hasNextSourcePage, isFetchingNextSourcePage, usePagedSource]);
  const sourceStatus: SourceHeaderProps["sourceStatus"] =
    firstSourcePage === undefined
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
            runAfterConfirm(onClose);
          },
        }),
    // 工作区切换标签保留后台草稿。独立视图离开前须确认尚未提交的修改。
    ...(onOpenDiff === undefined
      ? {}
      : {
          onOpenDiff: () => {
            if (workspaceManaged) onOpenDiff();
            else runAfterConfirm(onOpenDiff);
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
  const markdownToggle = canRenderMarkdown ? (
    <TooltipLabel
      tip={t(
        showRenderedMarkdown ? "projectDialog.showRawContent" : "projectDialog.previewMarkdown",
      )}
    >
      <Button
        aria-label={t(
          showRenderedMarkdown ? "projectDialog.showRawContent" : "projectDialog.previewMarkdown",
        )}
        onClick={() => {
          setPreferMarkdownPreview(!showRenderedMarkdown);
          writeMarkdownPreviewPreference(!showRenderedMarkdown, storage);
        }}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        {showRenderedMarkdown ? (
          <Code2 className="size-3.5" aria-hidden="true" />
        ) : (
          <Eye className="size-3.5" aria-hidden="true" />
        )}
      </Button>
    </TooltipLabel>
  ) : null;

  return (
    <section
      aria-label={formatDisplayPath(sourcePath)}
      className="file-theme flex h-full min-h-0 flex-col bg-raised"
      onScrollCapture={handleSourceScroll}
    >
      {editor.closeElement}
      {editor.conflictElement}
      <TextEditorNotice
        key={sourcePath}
        kind={usePagedSource && firstSourcePage === undefined ? null : editor.noticeKind}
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
              // 私有资源地址只能在 WebView 内解析，外部打开由后台重新校验任务权限。
              {...(nativeFileWindow && {
                onOpen: () => {
                  openSystemFile(reference.path);
                },
              })}
              name={fileName}
              src={client.getProjectPdfFileUrl(projectId, rootPath, reference.path, taskId)}
              labels={{
                open: t("projectDialog.pdfOpen"),
                unavailable: t("projectDialog.pdfUnavailable"),
              }}
            />
          </div>
        ) : previewKind === "image" ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader {...headerProps} />
            <ImagePreview
              alt={fileName}
              src={client.getProjectImageFileUrl(projectId, rootPath, reference.path, taskId)}
            />
          </div>
        ) : editor.ready && !showRenderedMarkdown ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] bg-content">
            <SourceHeader
              {...headerProps}
              sourceStatus={null}
              actions={
                <>
                  {markdownToggle}
                  <CodeBlockCopyButton getText={editor.getContent} />
                </>
              }
            />
            {editor.element}
          </div>
        ) : editor.loading ||
          (!editor.ready && firstSourcePage === undefined && sourceQuery.isPending) ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
            <SourceHeader {...headerProps} />
            <LoadingSkeleton
              variant="code"
              className="min-h-48 overflow-hidden px-5 py-4"
              label={t("projectDialog.loadingSource")}
            />
          </div>
        ) : !editor.ready && firstSourcePage === undefined && sourceQuery.error !== null ? (
          <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
            <SourceHeader {...headerProps} />
            {remoteFiles && !readError ? (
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
                    href={buildProjectFileDownloadUrl(
                      resourceClient.resourceBaseUrl(),
                      projectId,
                      reference.path,
                      rootPath,
                      taskId,
                    )}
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
            <SourceHeader {...headerProps} actions={markdownToggle} />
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
            pages={sourceCodePages}
            highlightedLine={reference.lineNumber}
            onHighlightedLineUnavailable={handleHighlightedLineUnavailable}
            language={sourceLanguage}
            showLineNumbers
          >
            <SourceHeader
              {...headerProps}
              actions={
                <>
                  {markdownToggle}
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
