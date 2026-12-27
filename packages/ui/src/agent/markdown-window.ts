import type { MarkdownBlockTree } from "@codexly/frontend-core/incremental-markdown-blocks";
import { SEQUENCE_PAGE_SIZE } from "@codexly/frontend-core/persistent-sequence";
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

const WINDOW_THRESHOLD = 200;
const TAIL_PAGES = 2;
const counts = new WeakMap<NonNullable<MarkdownBlockTree>, number>();

// marked 会把段间空行单独存入树。只统计有正文的块，复用稳定子树的计数，达到阈值后停止。
function countBlocks(tree: MarkdownBlockTree): number {
  if (!tree) return 0;
  const cached = counts.get(tree);
  if (cached !== undefined) return cached;
  let count = 0;
  if (tree.items) {
    for (const block of tree.items) if (/\S/u.test(block.source)) count++;
  } else {
    count = countBlocks(tree.left);
    if (count <= WINDOW_THRESHOLD) count += countBlocks(tree.right);
  }
  if (tree.size === tree.capacity) counts.set(tree, count);
  return count;
}

export function markdownTailStart(tree: MarkdownBlockTree) {
  if (
    !tree ||
    tree.size <= WINDOW_THRESHOLD ||
    typeof IntersectionObserver === "undefined" ||
    countBlocks(tree) <= WINDOW_THRESHOLD
  )
    return undefined;
  // 仅在跨页时改变传给树的边界，逐字追加仍由原来的 memo 跳过历史页。
  return (Math.ceil(tree.size / SEQUENCE_PAGE_SIZE) - TAIL_PAGES) * SEQUENCE_PAGE_SIZE;
}

interface Chunk {
  near: boolean;
  setHeight: (height: number | undefined) => void;
}

const windows = new WeakMap<Element, ReturnType<typeof createWindow>>();

function createWindow(root: Element) {
  const doc = root.ownerDocument;
  const viewport = root.closest('[data-slot="message-scroller-viewport"]');
  const anchor = root.closest("[data-conversation-anchor]");
  const chunks = new Map<Element, Chunk>();
  let searching = anchor?.getAttribute("data-search-match") === "true";
  let selected = false;

  function selectedRange() {
    const selection = doc.getSelection();
    return selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  }
  function sync(node: Element, chunk: Chunk, range: Range | null) {
    if (
      chunk.near ||
      searching ||
      node.contains(doc.activeElement) ||
      range?.intersectsNode(node)
    ) {
      chunk.setHeight(undefined);
    } else if (node.hasChildNodes()) {
      // 仅在卸载前读取最终布局，包含图片加载、换行和表格变化。隐藏面板的零高度不可覆盖测量。
      const height = node.getBoundingClientRect().height;
      if (height > 0) chunk.setHeight(height);
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      const range = selectedRange();
      for (const entry of entries) {
        const chunk = chunks.get(entry.target);
        if (!chunk || !entry.boundingClientRect.height) continue;
        chunk.near = entry.isIntersecting;
        sync(entry.target, chunk, range);
      }
    },
    { root: viewport, rootMargin: "480px 0px" },
  );

  const syncAll = () => {
    const range = selectedRange();
    for (const [node, chunk] of chunks) sync(node, chunk, range);
  };
  // 两端历史导航先标记消息，再从 DOM 创建高亮范围。补回正文后导航会自动重建范围。
  const search = new MutationObserver(() => {
    const next = anchor?.getAttribute("data-search-match") === "true";
    if (next === searching) return;
    searching = next;
    syncAll();
  });
  if (anchor) search.observe(anchor, { attributeFilter: ["data-search-match"] });

  const onSelection = (event: Event) => {
    const inside = selectedRange()?.intersectsNode(root) ?? false;
    // 输入框光标移动也会触发 selectionchange。只有进入、改变或离开本条回复的选区才需要更新。
    if (!inside && !selected) return;
    selected = inside;
    // copy 可能早于 selectionchange。原生复制读取选区前同步补齐被跨过的页，保留富文本格式。
    if (event.type === "copy") flushSync(syncAll);
    else syncAll();
  };
  doc.addEventListener("selectionchange", onSelection);
  doc.addEventListener("copy", onSelection, true);
  root.addEventListener("focusout", syncAll);

  return (node: Element, setHeight: Chunk["setHeight"]) => {
    // 初次打开、恢复滚动位置或流式跨过阈值时，不能等异步相交通知才补上当前视口。
    const bounds = node.getBoundingClientRect();
    const view = viewport?.getBoundingClientRect();
    const near =
      bounds.height > 0 &&
      bounds.bottom >= (view?.top ?? 0) &&
      bounds.top <= (view?.bottom ?? doc.documentElement.clientHeight);
    chunks.set(node, { near, setHeight });
    observer.observe(node);
    if (searching || near) setHeight(undefined);
    return () => {
      observer.unobserve(node);
      chunks.delete(node);
      if (chunks.size) return;
      observer.disconnect();
      search.disconnect();
      doc.removeEventListener("selectionchange", onSelection);
      doc.removeEventListener("copy", onSelection, true);
      root.removeEventListener("focusout", syncAll);
      windows.delete(root);
    };
  };
}

export function useMarkdownChunk(page: NonNullable<MarkdownBlockTree>, tail: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  // 未显示过的段落先按共享排版的一行正文加段间距估算，首次离开视口即改用实测像素。
  const [measured, setHeight] = useState<number | undefined>(tail ? undefined : 0);
  useLayoutEffect(() => {
    const node = ref.current;
    const root = node?.parentElement;
    if (!root || tail) return;
    const watch = windows.get(root) ?? createWindow(root);
    windows.set(root, watch);
    return watch(node, setHeight);
  }, [tail]);

  const height = tail ? undefined : measured;
  return {
    ref,
    height: height === 0 ? `${String(Math.max(1, countBlocks(page) * 2.8 - 1))}em` : height,
  };
}
