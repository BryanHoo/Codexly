import { ChevronDown, ChevronUp } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";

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
  labels: Readonly<{ more: string; less: string; loading: string; retry: string }>;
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
  if (!hasExtraTasks && !hasNextPage) return null;

  const loading = page?.isFetchingNextPage === true;
  const loadMore = () => {
    // 下一页错误由该列表的查询状态展示；展开已缓存任务时跳过重复的在途请求。
    if (hasNextPage && !loading) void fetchNextPage(scopeId).catch(() => undefined);
  };
  const Icon = expanded ? ChevronUp : ChevronDown;

  return (
    // 等宽网格列直接由按钮填满：单项覆盖整行，双项在中线相接。
    <div className="grid min-w-0 grid-flow-col auto-cols-fr">
      <Button
        aria-expanded={expanded}
        className={paginationButtonClassName}
        contentAlign="start"
        onClick={(event) => {
          const button = event.currentTarget;
          // 指针操作后释放焦点；键盘激活继续聚焦原按钮，收起后可直接再次展开。
          if (event.detail > 0) button.blur();
          setExpandedScopes((current) => {
            const next = new Set(current);
            if (expanded) next.delete(scopeId);
            else next.add(scopeId);
            return next;
          });
          if (expanded) {
            // 等列表缩短后再将按钮带回可见区域。
            requestAnimationFrame(() => {
              if (button.isConnected) button.scrollIntoView({ block: "nearest" });
            });
          } else {
            loadMore();
          }
        }}
        size="toolbar"
        type="button"
        variant="ghost"
      >
        <Icon aria-hidden="true" className="size-3" />
        <span className="truncate">{expanded ? labels.less : labels.more}</span>
      </Button>
      {expanded && hasNextPage ? (
        <Button
          className={`${paginationButtonClassName} justify-end`}
          disabled={loading}
          onClick={loadMore}
          size="toolbar"
          type="button"
          variant="ghost"
        >
          <ChevronDown aria-hidden="true" className="size-3" />
          <span className="truncate">
            {loading ? labels.loading : page?.error ? labels.retry : labels.more}
          </span>
        </Button>
      ) : null}
    </div>
  );
}
