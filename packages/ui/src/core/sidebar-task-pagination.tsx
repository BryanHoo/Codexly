import { ChevronDown, ChevronUp } from "lucide-react";
import { useRef, type Dispatch, type SetStateAction } from "react";

import { Button } from "./button.js";

const paginationButtonClassName =
  "gap-1 px-1.5 text-meta font-medium text-subtle-foreground hover:bg-transparent hover:text-foreground focus-visible:shadow-none focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-focus";

type SidebarTaskPaginationProps = Readonly<{
  scopeId: string;
  expanded: boolean;
  hasExtraTasks: boolean;
  hasNextPage: boolean;
  page?: Readonly<{ error: Error | null; isFetchingNextPage: boolean }> | undefined;
  setExpandedScopes: Dispatch<SetStateAction<ReadonlySet<string>>>;
  fetchNextPage: (scopeId: string) => Promise<void>;
  labels: Readonly<{
    exhausted: string;
    more: string;
    less: string;
    loading: string;
    retry: string;
  }>;
}>;

export function SidebarTaskPagination({
  scopeId,
  expanded,
  hasExtraTasks,
  hasNextPage,
  page,
  setExpandedScopes,
  fetchNextPage,
  labels,
}: SidebarTaskPaginationProps) {
  const moreButton = useRef<HTMLButtonElement>(null);
  if (!hasExtraTasks && !hasNextPage) return null;

  const exhausted = expanded && !hasNextPage;
  const loading = page?.isFetchingNextPage === true;
  const unavailable = expanded && (loading || exhausted);

  return (
    // 左右各占半行，展开前后保持命中区域不变，避免连续点击触发相反操作。
    <div className="grid min-w-0 grid-cols-2">
      <Button
        aria-disabled={unavailable || undefined}
        aria-expanded={expanded ? undefined : false}
        className={`${paginationButtonClassName} aria-disabled:cursor-default aria-disabled:hover:text-subtle-foreground aria-disabled:active:scale-100`}
        contentAlign="start"
        onClick={(event) => {
          // 末页仍保留左半行的触控命中，避免浏览器把靠近中线的点击吸附到「收起」。
          if (unavailable) return;
          if (event.detail > 0) event.currentTarget.blur();
          if (!expanded) setExpandedScopes((current) => new Set(current).add(scopeId));
          // 下一页错误由该列表的查询状态展示；展开已缓存任务时跳过重复的在途请求。
          if (hasNextPage && !loading) void fetchNextPage(scopeId).catch(() => undefined);
        }}
        ref={moreButton}
        size="toolbar"
        tabIndex={unavailable ? -1 : undefined}
        type="button"
        variant="ghost"
      >
        <ChevronDown aria-hidden="true" className={exhausted ? "invisible size-3" : "size-3"} />
        <span className="truncate">
          {exhausted
            ? labels.exhausted
            : expanded && loading
              ? labels.loading
              : expanded && page?.error
                ? labels.retry
                : labels.more}
        </span>
      </Button>
      {expanded ? (
        <Button
          aria-expanded={true}
          className={`${paginationButtonClassName} justify-end`}
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            // 右侧按钮收起后会卸载，键盘焦点交还给左侧按钮。
            else moreButton.current?.focus({ preventScroll: true });
            setExpandedScopes((current) => {
              const next = new Set(current);
              next.delete(scopeId);
              return next;
            });
            // 等列表缩短后再将按钮带回可见区域。
            requestAnimationFrame(() => moreButton.current?.scrollIntoView({ block: "nearest" }));
          }}
          size="toolbar"
          type="button"
          variant="ghost"
        >
          <ChevronUp aria-hidden="true" className="size-3" />
          <span className="truncate">{labels.less}</span>
        </Button>
      ) : null}
    </div>
  );
}
