import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import {
  INLINE_PATCH_LINES,
  limitInlinePatch,
  normalizeFileChangePatch,
} from "@codexly/frontend-core/file-change-patch";
import {
  disposeHighlighter,
  getFiletypeFromFileName,
  hasResolvedThemes,
  parsePatchFiles,
  preloadHighlighter,
  ResolvingLanguages,
  setCustomExtension,
  type FileDiffMetadata,
} from "@pierre/diffs";
import { FileDiff, WorkerPoolContext, type FileDiffProps } from "@pierre/diffs/react";
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
} from "@pierre/diffs/worker";
import type { ReactNode, WheelEvent } from "react";
import { Component, useEffect, useLayoutEffect, useMemo, useState } from "react";

const diffOptions = {
  diffIndicators: "bars",
  diffStyle: "unified",
  disableFileHeader: true,
  hunkSeparators: "line-info-basic",
  lineDiffType: "word-alt",
  overflow: "scroll",
  theme: { dark: "github-dark", light: "github-light" },
  themeType: "system",
  unsafeCSS: `
    pre { font-family: var(--ui-font-family-mono); font-size: var(--ui-font-size-body-small); }
    /* 由行内卡片注入紧凑尺寸，Shadow DOM 内覆盖分隔行；独立预览保留默认密度。 */
    [data-separator="line-info-basic"] {
      height: var(--codexly-diff-separator-height, 32px);
      font-size: var(--codexly-diff-separator-font-size, inherit);
    }
  `,
} satisfies NonNullable<FileDiffProps<undefined>["options"]>;
const diffThemes = Object.values(diffOptions.theme);

export function configureDiffLanguages(
  byExtension: Readonly<Record<string, string>>,
  byFileName: Readonly<Record<string, string>>,
) {
  for (const [extension, language] of Object.entries(byExtension)) {
    setCustomExtension(extension, language);
  }
  for (const [fileName, language] of Object.entries(byFileName)) {
    setCustomExtension(fileName, language);
  }
  setCustomExtension("Makefile", "makefile");
}

function findDiffHorizontalScroller(event: WheelEvent<HTMLDivElement>): HTMLElement | null {
  const pathScroller = event.nativeEvent
    .composedPath()
    .find(
      (target): target is HTMLElement =>
        target instanceof HTMLElement && target.hasAttribute("data-code"),
    );
  if (pathScroller !== undefined) {
    return pathScroller;
  }

  const renderer = event.currentTarget.querySelector<HTMLElement>(".file-diff-renderer");
  return renderer?.shadowRoot?.querySelector<HTMLElement>("[data-code]") ?? null;
}

function handleDiffWheel(event: WheelEvent<HTMLDivElement>) {
  // 触控板直接提供 deltaX；普通鼠标使用 Shift + Wheel 进行横向移动。
  const delta = event.deltaX !== 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0;
  if (delta === 0) {
    return;
  }

  const scroller = findDiffHorizontalScroller(event);
  if (scroller === null) {
    return;
  }
  scroller.scrollLeft += delta;
}

type PatchDiffViewerProps = Readonly<{
  path: string;
  patch: string;
  kind?: "create" | "delete" | "update";
  preloadLanguage?: boolean;
  unavailableLabel?: string;
  emptyLabel?: string;
  inlineLimitLabel?: string | undefined;
  staged?: { patch: string; stagedLabel: string; unstagedLabel: string } | undefined;
}>;

type ParsedDiffProps = Readonly<{ fileDiff: FileDiffMetadata }>;

let activePreviews = 0;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;

// 行内卡片、独立面板和所有分屏共用高亮器。只在最后一份预览离开后计时，滚回时复用语法。
function retainDiffHighlighter() {
  clearTimeout(releaseTimer);
  activePreviews++;
  return () => {
    if (--activePreviews > 0) return;
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined;
      // 未完成的动态导入仍会把语法和主题写入原实例，不能在此时销毁它。
      if (ResolvingLanguages.size > 0 || !hasResolvedThemes(diffThemes)) return;
      void disposeHighlighter().catch(() => {
        // 仅释放可重建的缓存，清理失败不应打断用户正在查看的其他内容。
      });
    }, 60_000);
  };
}

let largePreviews = 0;
let stopWorkerTimer: ReturnType<typeof setTimeout> | undefined;

function BackgroundDiff({ fileDiff }: ParsedDiffProps) {
  const [pool, setPool] = useState<WorkerPoolManager>();
  useLayoutEffect(() => {
    // 只在实际挂载后启动线程，所有分屏共享。切换文件时会短暂卸载预览，保留已加载的语法。
    clearTimeout(stopWorkerTimer);
    setPool(
      getOrCreateWorkerPoolSingleton({
        poolOptions: {
          poolSize: 1,
          totalASTLRUCacheSize: 1,
          workerFactory: () =>
            new Worker(new URL("@pierre/diffs/worker/worker-portable.js", import.meta.url), {
              type: "module",
            }),
        },
        highlighterOptions: { theme: diffOptions.theme },
      }),
    );
    largePreviews++;
    return () => {
      if (--largePreviews === 0) {
        stopWorkerTimer = setTimeout(terminateWorkerPoolSingleton, 5_000);
      }
    };
  }, []);
  if (!pool) return null;
  return (
    <WorkerPoolContext.Provider value={pool}>
      <DiffContent fileDiff={fileDiff} />
    </WorkerPoolContext.Provider>
  );
}

function DiffContent({ fileDiff }: ParsedDiffProps) {
  return (
    <div className="min-w-0" onWheel={handleDiffWheel}>
      <FileDiff className="file-diff-renderer" options={diffOptions} fileDiff={fileDiff} />
    </div>
  );
}

// 错误只影响当前预览；解析结果变化时清除失败状态，切换到正常文件即可恢复。
class DiffPreviewBoundary extends Component<
  Readonly<{ children: ReactNode; fallback: ReactNode; fileDiff: FileDiffMetadata }>,
  { failed: boolean; fileDiff: FileDiffMetadata }
> {
  override state = { failed: false, fileDiff: this.props.fileDiff };
  static getDerivedStateFromProps(
    props: { fileDiff: FileDiffMetadata },
    state: { fileDiff: FileDiffMetadata },
  ) {
    return props.fileDiff === state.fileDiff ? null : { failed: false, fileDiff: props.fileDiff };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function parsePreviewPatch(patch: string): FileDiffMetadata | undefined {
  // 二进制说明和空补丁没有文本块，不能交给只接受单文件补丁的渲染入口。
  if (patch.trim().length === 0 || /^(?:Binary files .* differ|GIT binary patch)\r?$/mu.test(patch))
    return undefined;
  try {
    const patches = parsePatchFiles(patch, undefined, true);
    const file =
      patches.length === 1 && patches[0]?.files.length === 1 ? patches[0].files[0] : undefined;
    return file !== undefined && file.hunks.length > 0 ? file : undefined;
  } catch {
    // Provider 返回的截断或异常补丁降级为局部提示，不向页面路由抛出解析错误。
    return undefined;
  }
}

function PreloadedDiff({ path, fileDiff }: ParsedDiffProps & Readonly<{ path: string }>) {
  const language = getFiletypeFromFileName(path);
  const [readyLanguage, setReadyLanguage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    // Pierre 首次挂载时不会重放异步高亮结果，预加载当前语言可避免首个 Diff 空白。
    void preloadHighlighter({
      langs: [language],
      themes: diffThemes,
    })
      .catch(() => {
        // 高亮不可用时仍允许渲染文本差异，并消费 Promise 拒绝，避免未处理异常。
      })
      .finally(() => {
        if (active) setReadyLanguage(language);
      });
    return () => {
      active = false;
    };
  }, [language]);

  if (readyLanguage !== language) {
    return <div className="min-h-24" role="status" />;
  }

  return <DiffContent fileDiff={fileDiff} />;
}

export function PatchDiffViewer({ staged, ...props }: PatchDiffViewerProps) {
  if (!staged) return <SinglePatch {...props} />;
  return (
    <>
      <h3 className="px-3 py-2 text-label text-muted-foreground">{staged.unstagedLabel}</h3>
      <SinglePatch {...props} />
      <h3 className="px-3 py-2 text-label text-muted-foreground">{staged.stagedLabel}</h3>
      <SinglePatch {...props} patch={staged.patch} />
    </>
  );
}

function SinglePatch({
  inlineLimitLabel,
  path,
  patch,
  kind = "update",
  preloadLanguage = false,
  unavailableLabel = path,
  emptyLabel = unavailableLabel,
}: PatchDiffViewerProps) {
  // 每次正文变化仅解析一次，直接传递解析结果，避免 PatchDiff 内部重复扫描全文。
  const { fileDiff, limited } = useMemo(() => {
    const normalized = normalizeFileChangePatch({ diff: patch, kind, path });
    const preview = inlineLimitLabel === undefined ? normalized : limitInlinePatch(normalized);
    return { fileDiff: parsePreviewPatch(preview), limited: preview !== normalized };
  }, [inlineLimitLabel, kind, patch, path]);
  const hasPreview = fileDiff !== undefined;
  useLayoutEffect(() => {
    if (hasPreview) return retainDiffHighlighter();
  }, [hasPreview]);
  // Codex 的无内容修改返回空串；桌面规范化后只剩文件头，两者都不是解析失败。
  const empty =
    patch.trim().length === 0 || /^--- [^\r\n]+\r?\n\+\+\+ [^\r\n]+\r?\n?$/u.test(patch);
  const fallback = (
    <div
      className="grid min-h-24 place-items-center text-body-small text-muted-foreground"
      role="status"
    >
      {formatDisplayPath(empty ? emptyLabel : unavailableLabel)}
    </div>
  );
  const notice = limited ? (
    <p className="px-3 py-2 text-caption text-muted-foreground" role="status">
      {inlineLimitLabel}
    </p>
  ) : null;
  if (fileDiff === undefined) return notice ?? fallback;
  // Worker 可先显示纯文本并自行加载语法，桌面端无需在主线程重复等待预加载。
  const background =
    fileDiff.unifiedLineCount > INLINE_PATCH_LINES && typeof Worker !== "undefined";
  return (
    <>
      {notice}
      <DiffPreviewBoundary fileDiff={fileDiff} fallback={fallback}>
        {background ? (
          <BackgroundDiff fileDiff={fileDiff} />
        ) : preloadLanguage ? (
          <PreloadedDiff path={path} fileDiff={fileDiff} />
        ) : (
          <DiffContent fileDiff={fileDiff} />
        )}
      </DiffPreviewBoundary>
    </>
  );
}
