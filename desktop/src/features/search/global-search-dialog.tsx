import { useSearchErrorNotification } from "@codexly/ui/core/search-error-notification";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { searchEngineFilter } from "@codexly/frontend-core/search-engines";
import { visibleSearchResults } from "@codexly/frontend-core/search-preview";
import { requestSplitTaskNavigation } from "@codexly/frontend-core/split-task-navigation";
import "./global-search.css";
import { useSearchOccurrences } from "./use-search-occurrences.js";
import { useSearchVisibility } from "./use-search-visibility.js";
import "../../i18n/global-search.js";
import { SearchResults, type SearchResult } from "./search-results.js";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, CircleX, LoaderCircle, Search, SearchX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentTask, Project } from "@/protocol/index.js";
import type { SearchOccurrence } from "@codexly/protocol";
import type { NativeWorkbenchClient } from "../projects/project-query-contracts.js";
import { useTranslation } from "../../i18n/i18n.js";
import { Button } from "../../shared/components/core/button.js";
import { Checkbox } from "../../shared/components/core/checkbox.js";
import { Input } from "../../shared/components/core/input.js";
import { Dialog, DialogContent, DialogTitle } from "../../shared/components/core/dialog.js";
import { prepareSearchFile } from "@codexly/workbench/open-search-file";
import { notifyActionError } from "@codexly/workbench/action-notifications";
import { useGlobalSearch, type SearchCategory } from "./use-global-search.js";
import { useHistoryLocation } from "./history-location.js";
import { SearchOccurrences } from "./search-occurrences.js";
import type { SearchFile } from "@codexly/workbench/search-files";

// 依赖集合变更时重置分页与历史定位，旧引擎的游标和结果不能进入新搜索范围。
export function GlobalSearchDialog(props: Parameters<typeof GlobalSearchDialogContent>[0]) {
  const engines = searchEngineFilter(useSelectedEngines());
  return <GlobalSearchDialogContent key={engines ?? "all"} {...props} />;
}

function GlobalSearchDialogContent({
  open,
  client,
  projects,
  onClose,
  onOpenFile,
}: Readonly<{
  open: boolean;
  client: NativeWorkbenchClient;
  projects: readonly Project[];
  onClose: () => void;
  onOpenFile: (file: SearchFile, kind: "image" | "source" | "pdf") => void;
}>) {
  const { t } = useTranslation("workbench");
  const navigate = useNavigate();
  const cache = useQueryClient();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<SearchCategory>("all");
  const [archived, setArchived] = useState(false);
  const [composing, setComposing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fileCursors, setFileCursors] = useState<(string | undefined)[]>([undefined]);
  const [taskCursors, setTaskCursors] = useState<(string | undefined)[]>([undefined]);
  const [historyCursors, setHistoryCursors] = useState<(string | undefined)[]>([undefined]);
  const [historyTask, setHistoryTask] = useState<AgentTask | null>(null);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const actionAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const visibility = useSearchVisibility(open, inputRef, listRef, actionAbortRef);
  const normalized = query.trim();
  const occurrences = useSearchOccurrences(client, historyTask, normalized, open);
  const results = useGlobalSearch(
    client,
    projects,
    historyTask === null ? normalized : "",
    category,
    archived,
    composing,
    taskCursors.at(-1),
    historyCursors.at(-1),
    open,
    category === "files" ? fileCursors.at(-1) : undefined,
  );
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const preview = category === "all";
  const rows: SearchResult[] = [];
  for (const kind of ["tasks", "history"] as const) {
    if (category !== "all" && category !== kind) continue;
    for (const result of visibleSearchResults(results[kind].data?.data, preview)) {
      rows.push({
        id: `${kind}:${result.task.id}`,
        kind,
        title: result.task.title,
        subtitle: projectNames.get(result.task.projectId) ?? t("globalSearch.temporary"),
        snippet: result.snippet,
        task: result.task,
        ...(result.occurrence ? { occurrence: result.occurrence } : {}),
      });
    }
  }
  if (category === "all" || category === "files") {
    for (const file of visibleSearchResults(results.files.data?.files, preview))
      rows.push({
        id: `file:${file.projectId}:${file.rootPath}:${file.path}`,
        kind: "files",
        title: file.name,
        subtitle: `${file.projectName} · ${formatDisplayPath(file.path)}`,
        snippet: "",
        file,
      });
  }
  const selectedIndex = Math.max(
    0,
    rows.findIndex((row) => row.id === selectedId),
  );
  const selected = rows[selectedIndex];
  const visibleQueries =
    category === "all" ? [results.tasks, results.history, results.files] : [results[category]];
  const loading =
    normalized.length > 0 && (results.waiting || visibleQueries.some((item) => item.isFetching));
  // 已完成的结果直接展示，等待当前范围收齐失败状态后再发一条通知。
  const failedQueries = visibleQueries.filter((result) =>
    result.isError ||
    (result.data && ("unavailableEngines" in result.data
      ? Boolean(result.data.unavailableEngines?.length)
      : "failedRoots" in result.data && result.data.failedRoots.length > 0)),
  );
  const failed = failedQueries.length > 0;
  useSearchErrorNotification(
    open && historyTask === null && normalized && !loading && failed
      ? t(rows.length ? "globalSearch.partial" : "globalSearch.error")
      : null,
    t("globalSearch.retry"),
    () => {
      for (const result of failedQueries) void result.refetch();
    },
  );

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  const openTask = async (task: AgentTask, occurrence?: SearchOccurrence) => {
    useHistoryLocation.getState().setLocation(
      occurrence === undefined
        ? null
        : {
            ...occurrence,
            projectId: task.projectId,
            taskId: task.id,
            query: normalized,
          },
    );
    // 搜索任务与历史定位使用点击时的活动分屏，已打开任务只切换焦点。
    if (requestSplitTaskNavigation({ projectId: task.projectId, taskId: task.id })) {
      onClose();
      return;
    }
    await (task.projectId === "temporary"
      ? navigate({ to: "/temporary/t/$taskId", params: { taskId: task.id } })
      : navigate({
          to: "/p/$projectId/t/$taskId",
          params: { projectId: task.projectId, taskId: task.id },
        }));
    onClose();
  };
  const openFile = async (file: SearchFile, signal: AbortSignal) => {
    const kind = await prepareSearchFile(client, cache, file, signal);
    if (kind !== null) {
      onOpenFile(file, kind);
      onClose();
    }
  };
  const activate = async (row: SearchResult) => {
    if (openingRef.current) return;
    openingRef.current = true;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setOpening(true);
    try {
      if (row.kind === "history" && row.task !== undefined) {
        // 列表已由后端校验，复用同一锚点，避免再次搜索改变点击目标。
        if (row.occurrence) await openTask(row.task, row.occurrence);
        else setHistoryTask(row.task);
      } else if (row.file !== undefined) await openFile(row.file, controller.signal);
      else if (row.task !== undefined) await openTask(row.task);
    } catch (error) {
      if (!controller.signal.aborted)
        notifyActionError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };
  const resetPages = () => {
    visibility.resetScroll();
    actionAbortRef.current?.abort();
    setSelectedId(null);
    setTaskCursors([undefined]);
    setHistoryCursors([undefined]);
    setFileCursors([undefined]);
    setHistoryTask(null);
  };
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent
          closeLabel={t("globalSearch.close")}
          aria-describedby={undefined}
          className="search-dialog-shell top-[12%] max-w-[44rem] -translate-y-0 gap-0 overflow-hidden p-0"
          onOpenAutoFocus={visibility.onOpenAutoFocus}
          onCloseAutoFocus={visibility.onCloseAutoFocus}
        >
          <DialogTitle className="sr-only">{t("globalSearch.title")}</DialogTitle>
          <div className="flex h-14 items-center gap-2.5 border-b border-separator pl-4 pr-14">
            <Search aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
            <Input
              ref={inputRef}
              autoComplete="off"
              spellCheck={false}
              maxLength={1024}
              aria-label={t("globalSearch.title")}
              placeholder={t("globalSearch.placeholder")}
              value={query}
              role="combobox"
              variant="embedded"
              data-global-search-input
              aria-autocomplete="list"
              aria-expanded={historyTask === null}
              aria-controls="global-search-results"
              aria-activedescendant={
                historyTask === null && selected !== undefined
                  ? `global-search-option-${selectedIndex}`
                  : undefined
              }
              className="h-9 rounded-control appearance-none border-0 bg-transparent p-0 text-body focus-visible:shadow-none"
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                resetPages();
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || composing) return;
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
                  event.preventDefault();
                  event.currentTarget.select();
                  return;
                }
                if (historyTask !== null || rows.length === 0) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setSelectedId(
                    rows[
                      (selectedIndex + (event.key === "ArrowDown" ? 1 : rows.length - 1)) %
                        rows.length
                    ]!.id,
                  );
                } else if (event.key === "Enter" && selected !== undefined) {
                  event.preventDefault();
                  void activate(selected);
                }
              }}
            />
            {query.length > 0 ? (
              <Button
                aria-label={t("globalSearch.clear")}
                className="shrink-0 text-subtle-foreground hover:text-foreground"
                size="icon-sm"
                variant="ghost"
                onClick={() => {
                  setQuery("");
                  resetPages();
                  inputRef.current?.focus();
                }}
              >
                <CircleX className="size-3.5" />
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2 border-b border-separator px-3">
            <div
              className="flex items-center gap-0.5"
              role="group"
              aria-label={t("globalSearch.categories")}
            >
              {(["all", "tasks", "history", "files"] as const).map((kind) => (
                <Button
                  key={kind}
                  className="search-category-tab"
                  size="sm"
                  variant="ghost"
                  aria-pressed={category === kind}
                  onClick={() => {
                    setCategory(kind);
                    resetPages();
                  }}
                >
                  {t(`globalSearch.${kind}`)}
                </Button>
              ))}
            </div>
            <label className="ml-auto flex cursor-pointer items-center gap-1.5 rounded-control px-2 py-1 text-caption text-muted-foreground transition-colors hover:text-foreground">
              <Checkbox
                checked={archived}
                onCheckedChange={(checked) => {
                  setArchived(checked === true);
                  resetPages();
                }}
              />
              {t("globalSearch.archived")}
            </label>
          </div>
          {historyTask !== null ? (
            <SearchOccurrences
              search={occurrences}
              listRef={listRef}
              onScroll={visibility.onScroll}
              task={historyTask}
              query={normalized}
              onBack={() => setHistoryTask(null)}
              onOpenTask={() => void openTask(historyTask)}
              onSelect={(occurrence) => void openTask(historyTask, occurrence)}
            />
          ) : (
            <div
              ref={listRef}
              onScroll={visibility.onScroll}
              className="max-h-[min(58vh,34rem)] min-h-72 overflow-y-auto p-2"
            >
              {normalized.length === 0 ? (
                <div className="grid min-h-64 place-items-center px-6 text-center text-muted-foreground">
                  <div>
                    <Search className="mx-auto mb-3 size-6 opacity-60" />
                    <p className="text-body-small">{t("globalSearch.hint")}</p>
                  </div>
                </div>
              ) : null}
              <SearchResults
                rows={rows}
                query={normalized}
                selectedId={selected?.id}
                busy={loading || opening}
                onActivate={(row) => void activate(row)}
                onSelect={setSelectedId}
              />
              {loading ? (
                <p
                  role="status"
                  className="flex items-center justify-center gap-2 p-5 text-caption text-muted-foreground"
                >
                  <LoaderCircle className="size-3.5 animate-spin" />
                  {t("globalSearch.loading")}
                </p>
              ) : null}
              {!loading && !failed && normalized && rows.length === 0 ? (
                <div
                  role="status"
                  className="grid min-h-56 place-items-center px-6 text-center text-muted-foreground"
                >
                  <div>
                    <SearchX className="mx-auto mb-3 size-6 opacity-60" />
                    <p className="text-body-small">{t("globalSearch.empty")}</p>
                  </div>
                </div>
              ) : null}
              {(["tasks", "history", "files"] as const).map((kind) => {
                if (category !== kind) return null;
                const cursors =
                  kind === "files" ? fileCursors : kind === "tasks" ? taskCursors : historyCursors;
                const setCursors =
                  kind === "files"
                    ? setFileCursors
                    : kind === "tasks"
                      ? setTaskCursors
                      : setHistoryCursors;
                const next = results[kind].data?.nextCursor;
                if (cursors.length === 1 && !next) return null;
                return (
                  <div
                    key={kind}
                    className="mt-2 flex items-center gap-2 border-t border-separator px-3 pt-3 text-caption"
                  >
                    <span className="mr-auto text-muted-foreground">
                      {t(`globalSearch.${kind}`)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={cursors.length === 1}
                      onClick={() => setCursors((current) => current.slice(0, -1))}
                    >
                      <ChevronLeft />
                      {t("globalSearch.previous")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!next}
                      onClick={() => {
                        if (next) setCursors((current) => [...current, next]);
                      }}
                    >
                      {t("globalSearch.next")}
                      <ChevronRight />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
          {historyTask === null ? (
            <div className="sidebar-dialog-band flex min-h-10 items-center justify-between border-t border-separator px-4 py-1.5 text-caption tabular-nums text-subtle-foreground">
              <p>{t("globalSearch.resultCount", { count: rows.length })}</p>
              <span className="ml-auto mr-3">{t("globalSearch.keyboard")}</span>
              {selected?.kind === "history" && selected.task !== undefined ? (
                <Button size="sm" variant="ghost" onClick={() => setHistoryTask(selected.task!)}>
                  {t("globalSearch.occurrences")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
