import { TooltipLabel } from "../core/tooltip.js";
import "./file-diff-card.css";
import { ChevronDown, FilePenLine } from "lucide-react";
import { memo, useCallback, useState, type ReactNode } from "react";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { Button } from "../core/button.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../core/collapsible.js";

// 每个会话滚动区共用一个观察器。以滚动区为根，提前加载视口上下约两张卡片的高亮。
const observers = new WeakMap<Element, IntersectionObserver>();
const previews = new WeakMap<Element, (height: number | undefined) => void>();

function observePreview(node: HTMLDivElement, setHeight: (height: number | undefined) => void) {
  const root = node.closest('[data-slot="message-scroller-viewport"]');
  if (!root || typeof IntersectionObserver === "undefined") {
    setHeight(undefined);
    return;
  }
  let observer = observers.get(root);
  if (!observer) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          // 隐藏窗口的零尺寸不能覆盖已有测量。保留选区、键盘焦点及补丁内部的阅读位置。
          if (
            !isIntersecting &&
            (!boundingClientRect.height ||
              target.scrollTop ||
              target.matches(":focus-within") ||
              target.ownerDocument.getSelection()?.containsNode(target, true))
          )
            continue;
          previews.get(target)?.(isIntersecting ? undefined : boundingClientRect.height);
        }
      },
      { root, rootMargin: "320px 0px" },
    );
    observers.set(root, observer);
  }
  previews.set(node, setHeight);
  observer.observe(node);
  return () => {
    observer.unobserve(node);
    previews.delete(node);
  };
}

/** AI Elements 折叠组合沿用工作台令牌；高亮正文折叠后卸载，两端共用紧凑密度。 */
export const FileDiffCard = memo(function FileDiffCard({
  path,
  additions,
  removals,
  status,
  statusLabel,
  openLabel,
  onOpen,
  children,
}: Readonly<{
  path: string;
  additions: number;
  removals: number;
  status: string;
  statusLabel: string;
  openLabel: string;
  onOpen: () => void;
  children: ReactNode;
}>) {
  // 首次相交之前不构造补丁渲染器，避免单轮批量修改文件时同时解析全部差异。
  const [height, setHeight] = useState<number | undefined>(
    typeof IntersectionObserver === "undefined" ? undefined : 160,
  );
  const observe = useCallback((node: HTMLDivElement | null) => {
    if (node) return observePreview(node, setHeight);
  }, []);
  // 文件名优先保留，目录作为次级上下文截断；完整路径仍可悬停查看及由读屏读取。
  const displayPath = formatDisplayPath(path).replaceAll("\\", "/");
  const separator = displayPath.lastIndexOf("/");
  const name = displayPath.slice(separator + 1);
  const directory = displayPath.slice(0, separator + 1);
  return (
    <Collapsible
      defaultOpen
      className="agent-file-diff-card"
      data-file-diff-card=""
      data-status={status}
    >
      <CollapsibleTrigger asChild>
        <TooltipLabel tip={displayPath}>
          <Button
            variant="ghost"
            size="embedded"
            type="button"
            className="agent-file-diff-header"
            aria-label={displayPath}
          >
            <FilePenLine className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="agent-file-diff-location">
              <span className="agent-file-diff-name" data-file-diff-name="">
                {name}
              </span>
              {directory ? <span className="agent-file-diff-directory">{directory}</span> : null}
            </span>
            <span className="agent-file-diff-stats">
              <span className="text-diff-added" data-zero={additions === 0}>
                +{additions}
              </span>
              <span className="text-diff-removed" data-zero={removals === 0}>
                −{removals}
              </span>
            </span>
            <ChevronDown className="agent-file-diff-chevron size-3.5" aria-hidden="true" />
          </Button>
        </TooltipLabel>
      </CollapsibleTrigger>
      <CollapsibleContent>
        {/* 限制正文而非整卡高度，长补丁内部滚动，标题和状态入口始终可见。 */}
        <div
          ref={observe}
          style={{ height }}
          className="agent-file-diff-content"
          data-file-diff-content=""
          // CSS 只阻止实际滚动穿透；还需隔离 React 事件，避免上游滚动器解除跟随。
          onWheel={(event) => {
            event.stopPropagation();
          }}
          onTouchMove={(event) => {
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (
              ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
            )
              event.stopPropagation();
          }}
        >
          {height === undefined ? children : null}
        </div>
      </CollapsibleContent>
      <div className="agent-file-diff-footer">
        <span role="status" className="agent-file-diff-status">
          <span className="agent-file-diff-status-dot" aria-hidden="true" />
          {statusLabel}
        </span>
        <Button
          variant="ghost"
          size="embedded"
          type="button"
          className="agent-file-diff-open"
          onClick={onOpen}
        >
          {openLabel}
          <span aria-hidden="true">↗</span>
        </Button>
      </div>
    </Collapsible>
  );
});
