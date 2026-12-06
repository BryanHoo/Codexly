import { TooltipLabel } from "./tooltip.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { Check, FolderGit2, GitBranch, LoaderCircle, Plus, Search, X } from "lucide-react";
import * as Tabs from "radix-ui/tabs";
import { useRef, useState } from "react";
import {
  buildComposerGitPicker,
  formatComposerWorkspacePath,
} from "@codexly/frontend-core/composer-git-picker";
import type { ProjectGitWorktree } from "@codexly/protocol";
import type { ComposerGitLabels } from "./composer-git-contracts.js";
import { Button } from "./button.js";
import "./composer-git-picker.css";

type PickerProps = Readonly<{
  labels: ComposerGitLabels;
  branches: readonly string[];
  branch: string | null;
  rootPath: string | undefined;
  worktrees: readonly ProjectGitWorktree[] | undefined;
  hasWorkspace: boolean;
  error: boolean;
  pending: boolean;
  onRetry: () => void;
  onSelectWorktree: (path: string) => void;
  onSelectBranch: (branch: string) => void;
  onCreate: (kind: "branch" | "worktree", initialBranch: string) => void;
}>;

/** 分支表示同一目录内的检出，工作树表示独立目录；视图与创建入口一一对应。 */
export function ComposerGitPicker(props: PickerProps) {
  const { labels } = props;
  const [view, setView] = useState<"branch" | "worktree">("branch");
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mainPath = props.worktrees?.[0]?.path;
  const model = buildComposerGitPicker(
    props.branches,
    props.branch,
    props.worktrees ?? [],
    props.rootPath,
    query,
  );
  const worktreeView = view === "worktree";
  const items = worktreeView
    ? model.worktrees.map((item) => ({
        value: item.path,
        title: item.branch ?? labels.missing,
        description: formatComposerWorkspacePath(item.path, mainPath),
        selected: item.selected,
        disabled: props.pending,
        badge: item.main ? labels.mainWorktree : undefined,
        fullPath: item.path,
      }))
    : model.branches.map((item) => ({
        value: item.name,
        title: item.name,
        description: item.occupiedPath
          ? formatComposerWorkspacePath(item.occupiedPath, mainPath)
          : undefined,
        selected: item.selected,
        disabled: props.pending || item.occupiedPath !== undefined,
        badge: item.occupiedPath ? labels.occupied : undefined,
        fullPath: item.occupiedPath,
      }));
  const selectedIndex = items.findIndex((item) => item.selected && !item.disabled);
  const tabStop = selectedIndex >= 0 ? selectedIndex : items.findIndex((item) => !item.disabled);
  const searchLabel = worktreeView ? labels.searchWorktrees : labels.searchBranches;
  const Icon = worktreeView ? FolderGit2 : GitBranch;
  const loading = worktreeView && props.worktrees === undefined && !props.error;
  const trimmedQuery = query.trim();
  return (
    <Tabs.Root
      value={view}
      onValueChange={(value) => {
        setView(value === "worktree" ? "worktree" : "branch");
        setQuery("");
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* 仅在支持工作树切换时展示极简双标签，避免单视图下的冗余层级。 */}
      {props.hasWorkspace ? (
        <Tabs.List
          aria-label={labels.pickerTitle}
          className="flex h-9 shrink-0 items-stretch border-b border-separator px-1.5"
        >
          {(["branch", "worktree"] as const).map((kind) => (
            <TooltipLabel
              key={kind}
              tip={kind === "worktree" ? labels.worktreeHint : labels.branchHint}
            >
              <Tabs.Trigger
                value={kind}
                className="git-picker-tab flex flex-1 items-center justify-center gap-1.5 px-2 text-caption outline-none focus-visible:shadow-focus"
              >
                <span>{kind === "worktree" ? labels.worktrees : labels.branches}</span>
                <span className="text-meta tabular-nums text-subtle-foreground">
                  {kind === "worktree" ? (props.worktrees?.length ?? "–") : props.branches.length}
                </span>
              </Tabs.Trigger>
            </TooltipLabel>
          ))}
        </Tabs.List>
      ) : null}
      <Tabs.Content value={view} className="flex min-h-0 flex-1 flex-col outline-none">
        <div className="git-picker-search flex h-9 shrink-0 items-center gap-2 border-b border-separator px-3 pointer-coarse:h-10">
          <Search aria-hidden="true" className="size-3.5 shrink-0 text-subtle-foreground" />
          <input
            ref={searchInputRef}
            aria-label={searchLabel}
            type="search"
            className="min-w-0 flex-1 bg-transparent text-label text-foreground outline-none placeholder:text-subtle-foreground"
            placeholder={searchLabel}
            value={query}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query !== "") {
                // 有搜索关键词时优先清空输入，不直接关闭整个分支浮层。
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
                return;
              }
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              const options = listRef.current?.querySelectorAll<HTMLButtonElement>(
                '[role="option"]:not(:disabled)',
              );
              const target =
                event.key === "ArrowDown" ? options?.[0] : options?.[options.length - 1];
              if (target) {
                event.preventDefault();
                target.focus();
              }
            }}
          />
          {query !== "" ? (
            <Button
              aria-label={labels.close}
              className="size-5 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
              size="embedded"
              type="button"
              variant="ghost"
            >
              <X aria-hidden="true" className="size-3" />
            </Button>
          ) : null}
        </div>
        {loading || (worktreeView && props.error) ? (
          <div
            className="grid min-h-20 place-content-center gap-1.5 px-3 py-4 text-center text-caption text-muted-foreground"
            role="status"
          >
            {loading ? (
              <span className="inline-flex items-center gap-1.5">
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                <span>{labels.loading}</span>
              </span>
            ) : (
              <>
                {labels.loadError}
                <Button variant="link" onClick={props.onRetry}>
                  {labels.retry}
                </Button>
              </>
            )}
          </div>
        ) : (
          <div
            ref={listRef}
            role="listbox"
            aria-label={worktreeView ? labels.worktrees : labels.branches}
            aria-busy={props.pending}
            className="min-h-0 space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
            onKeyDown={(event) => {
              // 方向键只移动焦点，Enter/空格才执行 Git 操作，避免浏览列表时意外切换目录或分支。
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              const options = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="option"]:not(:disabled)',
                ),
              ];
              if (options.length === 0) return;
              const index = options.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? options.length - 1
                    : (index + (event.key === "ArrowDown" ? 1 : -1) + options.length) %
                      options.length;
              event.preventDefault();
              options[next]?.focus();
            }}
          >
            {items.length === 0 ? (
              <p role="status" className="px-2 py-5 text-center text-caption text-muted-foreground">
                {labels.noResults}
              </p>
            ) : (
              items.map((item, index) => (
                <TooltipLabel key={item.value} tip={formatDisplayPath(item.fullPath) ?? item.title}>
                  <button
                    role="option"
                    aria-selected={item.selected}
                    aria-label={item.title}
                    aria-description={
                      [item.badge, item.fullPath].filter(Boolean).join(" · ") || undefined
                    }
                    type="button"
                    disabled={item.disabled}
                    tabIndex={index === tabStop ? 0 : -1}
                    className="git-picker-option flex min-h-8 w-full items-center gap-2 rounded-control px-2 py-1 text-left text-label pointer-coarse:min-h-10 outline-none focus-visible:bg-control-hover focus-visible:shadow-focus disabled:cursor-not-allowed disabled:opacity-45"
                    onClick={() => {
                      if (!item.selected)
                        (worktreeView ? props.onSelectWorktree : props.onSelectBranch)(item.value);
                    }}
                  >
                    <Icon
                      aria-hidden="true"
                      className={`size-3.5 shrink-0 ${item.selected ? "text-foreground" : "text-muted-foreground"}`}
                    />
                    <span className="grid min-w-0 flex-1">
                      <span
                        className={`truncate ${item.selected ? "font-medium text-foreground" : "text-foreground"}`}
                      >
                        {item.title}
                      </span>
                      {item.description ? (
                        <span className="truncate font-mono text-meta text-subtle-foreground">
                          {item.description}
                        </span>
                      ) : null}
                    </span>
                    {item.badge ? (
                      <span className="shrink-0 text-meta text-subtle-foreground">
                        {item.badge}
                      </span>
                    ) : null}
                    {item.selected ? (
                      <Check
                        aria-label={labels.current}
                        className="size-3.5 shrink-0 text-foreground"
                      />
                    ) : null}
                  </button>
                </TooltipLabel>
              ))
            )}
          </div>
        )}
        <div className="mt-auto shrink-0 border-t border-separator p-1.5">
          <Button
            aria-label={worktreeView ? labels.createWorktree : labels.createBranch}
            variant="ghost"
            size="embedded"
            disabled={props.pending || (worktreeView && props.worktrees === undefined)}
            className="min-h-8 w-full justify-start gap-2 rounded-control px-2 py-1 text-label text-muted-foreground hover:text-foreground pointer-coarse:min-h-10"
            onClick={() => {
              props.onCreate(view, trimmedQuery);
            }}
          >
            <Plus aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              {worktreeView ? labels.createWorktree : labels.createBranch}
            </span>
            {trimmedQuery !== "" ? (
              <span className="ml-auto max-w-28 shrink-0 truncate font-mono text-meta text-subtle-foreground">
                {trimmedQuery}
              </span>
            ) : null}
          </Button>
        </div>
      </Tabs.Content>
    </Tabs.Root>
  );
}
