import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, FileMinus2, FilePenLine, FilePlus2, Folder, Undo2 } from "lucide-react";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "./button.js";
import { TooltipLabel, Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";
import { Checkbox } from "./checkbox.js";
import { cn } from "../lib/utils.js";
type FileNavigationViewMode = "tree" | "list";
import {
  buildCommitChangeTree,
  type CommitChange,
  type CommitChangeTreeNode,
} from "@codexly/frontend-core/commit-change-tree-model";

type Row<Change extends CommitChange> = Readonly<{ key: string; label: string; depth: number }> &
  (
    | Readonly<{ kind: "section"; paths: readonly string[]; primary: boolean }>
    | Readonly<{ kind: "folder"; path: string; name: string }>
    | Readonly<{ kind: "file"; change: Change; name: string }>
  );
const EMPTY: readonly CommitChange[] = [];

function appendRows<Change extends CommitChange>(
  rows: Row<Change>[],
  nodes: readonly CommitChangeTreeNode[],
  changes: ReadonlyMap<string, Change>,
  label: string,
  collapsed: ReadonlySet<string>,
  depth = 0,
) {
  for (const node of nodes) {
    const key = `${label}:${node.path}`;
    if (node.kind === "folder") {
      rows.push({ key, label, depth, kind: "folder", path: node.path, name: node.name });
      if (!collapsed.has(key))
        appendRows(rows, node.children, changes, label, collapsed, depth + 1);
    } else {
      const change = changes.get(node.path);
      if (change) rows.push({ key, label, depth, kind: "file", name: node.name, change });
    }
  }
}

export function CommitChangesTreeSection<Change extends CommitChange>({
  changes,
  disabled = false,
  label,
  onOpenFileDiff,
  onSelectedPathsChange,
  selectedPaths,
  viewMode = "tree",
  secondaryChanges = EMPTY as readonly Change[],
  secondaryLabel = "",
  statsAvailable = false,
  onDiscardPath,
  discardLabel = "Discard changes",
  primarySectionAction,
  emptyMessage,
}: Readonly<{
  changes: readonly Change[];
  disabled?: boolean;
  label: string;
  onOpenFileDiff: (change: Change) => void;
  onSelectedPathsChange: (paths: Set<string>) => void;
  selectedPaths: ReadonlySet<string>;
  viewMode?: FileNavigationViewMode;
  secondaryChanges?: readonly Change[];
  secondaryLabel?: string;
  statsAvailable?: boolean;
  onDiscardPath?: ((path: string) => void) | undefined;
  discardLabel?: string;
  primarySectionAction?: ReactNode;
  emptyMessage?: string | undefined;
}>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const focusRequest = useRef<number | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const hasPrimarySectionAction = primarySectionAction != null;
  const sections = useMemo(
    () =>
      [
        { changes, label, primary: true },
        { changes: secondaryChanges, label: secondaryLabel, primary: false },
      ]
        .filter(
          (section) => section.changes.length > 0 || (section.primary && hasPrimarySectionAction),
        )
        .map((section) => ({
          ...section,
          paths: section.changes.map((change) => change.path),
          byPath: new Map(section.changes.map((change) => [change.path, change])),
          nodes: viewMode === "tree" ? buildCommitChangeTree(section.changes) : [],
          sorted:
            viewMode === "list"
              ? section.changes.toSorted((a, b) => a.path.localeCompare(b.path, "en"))
              : [],
        })),
    [changes, hasPrimarySectionAction, label, secondaryChanges, secondaryLabel, viewMode],
  );
  const rows = useMemo(() => {
    const result: Row<Change>[] = [];
    for (const section of sections) {
      result.push({
        key: section.label,
        label: section.label,
        depth: 0,
        kind: "section",
        paths: section.paths,
        primary: section.primary,
      });
      if (viewMode === "tree")
        appendRows(result, section.nodes, section.byPath, section.label, collapsed);
      else
        for (const change of section.sorted)
          result.push({
            key: `${section.label}:${change.path}`,
            kind: "file",
            label: section.label,
            depth: 0,
            name: change.path,
            change,
          });
    }
    return result;
  }, [sections, collapsed, viewMode]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: () => 32,
    overscan: 8,
    initialRect: { width: 400, height: 400 },
  });
  const visible = virtualizer.getVirtualItems();
  useLayoutEffect(() => {
    if (focusRequest.current === null) return;
    const row = scrollRef.current?.querySelector<HTMLElement>(
      `[data-row-index="${String(focusRequest.current)}"]`,
    );
    if (row) {
      row.focus();
      focusRequest.current = null;
    }
  }, [visible]);
  const toggle = (path: string) => {
    const next = new Set(selectedPaths);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    onSelectedPathsChange(next);
  };
  const toggleFolder = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const navigate = (event: KeyboardEvent, index: number) => {
    const next =
      event.key === "ArrowDown"
        ? index + 1
        : event.key === "ArrowUp"
          ? index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? rows.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    focusRequest.current = Math.max(0, Math.min(rows.length - 1, next));
    virtualizer.scrollToIndex(focusRequest.current, { align: "auto" });
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-row-index="${String(focusRequest.current)}"]`)
      ?.focus();
  };
  return (
    <div
      ref={scrollRef}
      className="h-full min-h-0 flex-1 overflow-y-auto overscroll-contain"
      data-slot="commit-changes-scroll"
    >
      {/* 两个分组共享一个虚拟窗口，DOM 数量只随视口高度变化。 */}
      <div
        role="tree"
        aria-label={label}
        data-slot={viewMode === "list" ? "commit-changes-list" : "commit-changes-tree"}
        style={{ height: virtualizer.getTotalSize(), position: "relative" }}
      >
        {visible.map((item) => {
          const row = rows[item.index];
          if (!row) return null;
          const style = {
            height: 32,
            left: 0,
            top: 0,
            width: "100%",
            position: "absolute" as const,
            transform: `translateY(${String(item.start)}px)`,
            paddingLeft: 12 + row.depth * 14,
          };
          if (row.kind === "section") {
            const count = row.paths.reduce((sum, path) => sum + Number(selectedPaths.has(path)), 0);
            return (
              <div
                role="treeitem"
                key={row.key}
                style={style}
                className="flex items-center gap-1.5 pr-3"
                data-row-index={item.index}
                tabIndex={-1}
                onKeyDown={(event) => {
                  navigate(event, item.index);
                }}
              >
                <Checkbox
                  aria-label={row.label}
                  checked={
                    count === 0 ? false : count === row.paths.length ? true : "indeterminate"
                  }
                  disabled={disabled || row.paths.length === 0}
                  onCheckedChange={(checked) => {
                    const next = new Set(selectedPaths);
                    for (const path of row.paths) {
                      if (checked) next.add(path);
                      else next.delete(path);
                    }
                    onSelectedPathsChange(next);
                  }}
                />
                <h3 className="mr-auto text-label font-semibold">{row.label}</h3>
                {row.primary ? primarySectionAction : null}
                <span className="inspector-count-pill">{row.paths.length}</span>
              </div>
            );
          }
          const folder = row.kind === "folder";
          const expanded = folder && !collapsed.has(row.key);
          const path = folder ? row.path : row.change.path;
          const kind = folder ? "update" : row.change.kind;
          const Icon = folder
            ? Folder
            : kind === "create"
              ? FilePlus2
              : kind === "delete"
                ? FileMinus2
                : FilePenLine;
          const open = () => {
            if (folder) toggleFolder(row.key);
            else onOpenFileDiff(row.change);
          };
          return (
            <div
              key={row.key}
              role="treeitem"
              aria-label={formatDisplayPath(path)}
              aria-level={viewMode === "tree" ? row.depth + 1 : undefined}
              aria-expanded={folder ? expanded : undefined}
              tabIndex={0}
              data-row-index={item.index}
              style={style}
              className="inspector-change-row group flex cursor-pointer items-center gap-1.5 pr-3 font-mono text-label hover:bg-control-hover focus-visible:shadow-focus"
              onClick={open}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                navigate(event, item.index);
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  open();
                }
                if (
                  folder &&
                  ((event.key === "ArrowLeft" && expanded) ||
                    (event.key === "ArrowRight" && !expanded))
                ) {
                  event.preventDefault();
                  toggleFolder(row.key);
                }
              }}
            >
              {folder ? (
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    "inspector-tree-chevron size-3.5 shrink-0 text-muted-foreground",
                    expanded && "rotate-90",
                  )}
                />
              ) : (
                <Checkbox
                  aria-label={`${row.label}: ${formatDisplayPath(path)}`}
                  checked={selectedPaths.has(path)}
                  disabled={disabled}
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                  onCheckedChange={() => {
                    toggle(path);
                  }}
                />
              )}
              <Icon
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0",
                  folder
                    ? "text-brand"
                    : kind === "create"
                      ? "text-diff-added"
                      : kind === "delete"
                        ? "text-danger"
                        : "text-warning",
                )}
              />
              <TooltipLabel tip={formatDisplayPath(path)}>
                <span className="min-w-0 flex-1 truncate">{formatDisplayPath(row.name)}</span>
              </TooltipLabel>
              {!folder && statsAvailable && row.change.stats !== undefined && (
                <span
                  className="flex shrink-0 gap-1 text-meta tabular-nums"
                  aria-label={`+${String(row.change.stats.additions)} -${String(row.change.stats.removals)}`}
                >
                  <span className="text-diff-added">+{row.change.stats.additions}</span>
                  <span className="text-diff-removed">-{row.change.stats.removals}</span>
                </span>
              )}
              {!folder && onDiscardPath ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      disabled={disabled}
                      aria-label={`${discardLabel}: ${formatDisplayPath(path)}`}
                      className="inspector-change-discard size-7 shrink-0 text-muted-foreground hover:text-danger"
                      onClick={(event) => {
                        event.stopPropagation();
                        onDiscardPath(path);
                      }}
                    >
                      <Undo2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{discardLabel}</TooltipContent>
                </Tooltip>
              ) : null}
              {!folder && (
                <span className="inspector-change-badge" data-kind={kind}>
                  {kind === "create" ? "A" : kind === "delete" ? "D" : "M"}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {emptyMessage ? (
        <p className="p-3 text-caption text-muted-foreground">{emptyMessage}</p>
      ) : null}
    </div>
  );
}
