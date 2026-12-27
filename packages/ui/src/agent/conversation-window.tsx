import { flushSync } from "react-dom";
import {
  defaultRangeExtractor,
  observeElementOffset,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { LayoutActions } from "./conversation-anchor.js";

const estimateSize = () => 280;
const initialHeight = 640;

// 只保留实际选中的已挂载行和焦点行。跨越占位区的选区不能触发整段历史重新挂载。
function usePinnedTurns(contentRef: RefObject<HTMLDivElement | null>) {
  const [keys, setKeys] = useState<string[]>([]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const doc = content.ownerDocument;
    const sync = () => {
      const selection = doc.getSelection();
      const range =
        selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      const focused = doc.activeElement;
      const pinned: string[] = [];
      if (content.contains(focused) || range?.intersectsNode(content)) {
        for (const node of content.children) {
          const key = node.getAttribute("data-message-id");
          if (key && (node.contains(focused) || range?.intersectsNode(node))) pinned.push(key);
        }
      }
      setKeys((previous) =>
        previous.length === pinned.length && previous.every((key, i) => key === pinned[i])
          ? previous
          : pinned,
      );
    };
    doc.addEventListener("selectionchange", sync);
    content.addEventListener("focusin", sync);
    content.addEventListener("focusout", sync);
    return () => {
      doc.removeEventListener("selectionchange", sync);
      content.removeEventListener("focusin", sync);
      content.removeEventListener("focusout", sync);
    };
  }, [contentRef]);
  return keys;
}

export function useConversationWindow(
  count: number,
  keyAt: (index: number) => string,
  contentRef: RefObject<HTMLDivElement | null>,
  viewportRef: RefObject<HTMLDivElement | null>,
  layoutActions: RefObject<LayoutActions>,
  target: number | undefined,
) {
  const [gap, setGap] = useState(24);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (content) setGap(parseFloat(getComputedStyle(content).rowGap) || 0);
  }, [contentRef]);
  const pinned = usePinnedTurns(contentRef);
  const pinnedIndices = useMemo(() => {
    if (!pinned.length) return [];
    const keys = new Set(pinned);
    const indices: number[] = [];
    for (let i = 0; i < count; i++) if (keys.has(keyAt(i))) indices.push(i);
    return indices;
  }, [count, keyAt, pinned]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      // 挂载目标附近的行，让目录和搜索能在实测布局上精确定位。尾部两行持续接收增量与提交接管。
      const indices = new Set(defaultRangeExtractor(range));
      if (target !== undefined && target < range.count) {
        for (const index of defaultRangeExtractor({
          ...range,
          startIndex: target,
          endIndex: target,
        }))
          indices.add(index);
      }
      for (const index of pinnedIndices) indices.add(index);
      if (range.count > 1) indices.add(range.count - 2);
      indices.add(range.count - 1);
      return [...indices].sort((a, b) => a - b);
    },
    [pinnedIndices, target],
  );

  const first = count ? keyAt(0) : undefined;
  const previousFirst = useRef(first);
  const prepending = previousFirst.current !== undefined && first !== previousFirst.current;
  useLayoutEffect(() => {
    previousFirst.current = first;
  }, [first]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count,
    getItemKey: keyAt,
    getScrollElement: () => viewportRef.current,
    estimateSize,
    initialRect: { width: 0, height: initialHeight },
    initialOffset: Math.max(0, count * (estimateSize() + gap) - initialHeight),
    // 仅在补页时按旧回合键平移窗口。日常跟随由 Message Scroller 统一计算，包含页脚与阅读留白。
    anchorTo: prepending ? "end" : "start",
    gap,
    overscan: 3,
    // 只有原生滚动需要在当前帧换窗。行挂载和尺寸回调中同步提交会导致嵌套提交和尺寸观察循环。
    useFlushSync: false,
    observeElementOffset: (instance, update) =>
      observeElementOffset(instance, (offset, scrolling) => {
        if (scrolling)
          flushSync(() => {
            update(offset, true);
          });
        else update(offset, false);
      }),
    rangeExtractor,
  });
  // 跳转和置底由滚动器直接定位。WebKit 可能尚未派发 scroll，按旧偏移补偿行高会覆盖新位置。
  // 阅读历史时仍补偿上方的行，尾部两行交给阅读留白和提交定位处理。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _, list) =>
    target === undefined &&
    !layoutActions.current.following &&
    item.index < list.options.count - 2 &&
    item.end <= (list.scrollOffset ?? 0);
  return { virtualizer, gap };
}
