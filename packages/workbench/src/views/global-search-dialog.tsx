import { useSearchErrorNotification } from "@codexly/ui/core/search-error-notification";
import { useSelectedEngines } from "@codexly/ui/core/engine-selection";
import { searchEngineFilter } from "@codexly/frontend-core/search-engines";
import {
  getTaskRoute,
  projectRouteId,
  requestSplitTaskNavigation,
} from "@codexly/frontend-core/split-task-navigation";

import type { AgentTask, Project, SearchOccurrence } from "@codexly/protocol";
import { useNavigate } from "@tanstack/react-router";
import { CircleX, LoaderCircle, Search, SearchX } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useTranslation } from "react-i18next";
import { Button } from "@codexly/ui/core/button";
import { Checkbox } from "@codexly/ui/core/checkbox";
import { Dialog, DialogContent, DialogTitle } from "@codexly/ui/core/dialog";
import { Input } from "@codexly/ui/core/input";
import { notifyActionError } from "../action-notifications.js";
import { useRemoteFiles } from "../access-context.js";
import type { CodexlyClient } from "../project-query-contracts.js";
import { useHistoryLocation } from "../history-location.js";
import { prepareSearchFile } from "../open-search-file.js";
import { SearchOccurrences } from "./search-occurrences.js";
import { SearchPagination } from "./search-pagination.js";
import { SearchResults, type SearchResult } from "./search-results.js";
import type { ProjectSidebarProps } from "../project-sidebar-props.js";
import { useServerSources } from "./server-sources.js";
import {
  SearchSource,
  collectSearchResults,
  type SearchPage,
  type SourceCursors,
} from "./search-source.js";
import type { SearchCategory } from "../use-global-search.js";
import { useSearchVisibility } from "../use-search-visibility.js";

// 依赖集合变更时重置分页与历史定位，旧引擎的游标和结果不能进入新搜索范围。
export function GlobalSearchDialog(props: Parameters<typeof GlobalSearchDialogContent>[0]) {
  const engines = searchEngineFilter(useSelectedEngines());
  return <GlobalSearchDialogContent key={engines ?? "all"} {...props} />;
}

function GlobalSearchDialogContent({
  client,
  onClose,
  onOpenFile,
  open,
  projects,
}: Readonly<{
  client: CodexlyClient;
  onClose: () => void;
  onOpenFile: ProjectSidebarProps["onOpenFile"];
  open: boolean;
  projects: readonly Project[];
}>) {
  const { t } = useTranslation("workbench");
  const remoteFiles = useRemoteFiles();
  const navigate = useNavigate();
  const sources = useServerSources<SearchPage>();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<SearchCategory>("all");
  const [archived, setArchived] = useState(false);
  const [composing, setComposing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cursors, setCursors] = useState<(SourceCursors | undefined)[]>([undefined]);
  const [history, setHistory] = useState<{ task: AgentTask; sourceId: string } | null>(null);
  const historySource = sources.values.find((s) => s.id === history?.sourceId);
  const historyTask = historySource && history ? history.task : null;
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const actionAbortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const visibility = useSearchVisibility(open, inputRef, listRef, actionAbortRef);
  const normalized = query.trim();
  const { rows, nextCursor, loading, failures } = collectSearchResults(
    sources.values,
    category,
    t("globalSearch.temporary"),
  );
  const selectedIndex = Math.max(
    0,
    rows.findIndex((row) => row.id === selectedId),
  );
  const selected = rows[selectedIndex];
  const failed = failures.length > 0;
  useSearchErrorNotification(
    open && historyTask === null && normalized && !loading && failed
      ? t(rows.length ? "globalSearch.partial" : "globalSearch.error")
      : null,
    t("globalSearch.retry"),
    () => {
      for (const result of failures) void result.refetch();
    },
  );

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  const openTask = async (task: AgentTask, sourceId: string, occurrence?: SearchOccurrence) => {
    const source = sources.values.find((item) => item.id === sourceId);
    if (!source) return;
    const { connectionId } = source;
    const projectId = projectRouteId(task.projectId, connectionId);
    useHistoryLocation.getState().setLocation(
      occurrence === undefined
        ? null
        : {
            ...occurrence,
            ...(connectionId && { connectionId }),
            projectId: task.projectId,
            query: normalized,
            taskId: task.id,
          },
    );
    // 搜索任务与历史定位使用点击时的活动分屏，已打开任务只切换焦点。
    if (requestSplitTaskNavigation({ projectId, taskId: task.id })) {
      onClose();
      return;
    }
    await navigate(getTaskRoute(projectId, task.id));
    onClose();
  };
  const activate = async (row: SearchResult) => {
    const source = sources.values.find((item) => item.id === row.sourceId);
    if (!source || openingRef.current) return;
    openingRef.current = true;
    const controller = new AbortController();
    actionAbortRef.current = controller;
    setOpening(true);
    try {
      if (row.kind === "history" && row.task !== undefined) {
        if (row.occurrence === undefined) setHistory({ task: row.task, sourceId: row.sourceId });
        else await openTask(row.task, row.sourceId, row.occurrence);
      } else if (row.file !== undefined) {
        const kind = await prepareSearchFile(
          source.value.client,
          source.value.cache,
          row.file,
          controller.signal,
          !!source.connectionId || remoteFiles,
        );
        if (kind !== null) {
          onOpenFile(
            { ...row.file, projectId: projectRouteId(row.file.projectId, source.connectionId) },
            kind,
          );
          onClose();
        }
      } else if (row.task !== undefined) await openTask(row.task, row.sourceId);
    } catch (error) {
      if (!controller.signal.aborted) {
        notifyActionError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };
  const resetPages = () => {
    visibility.resetScroll();
    actionAbortRef.current?.abort();
    setSelectedId(null);
    setCursors([undefined]);
    setHistory(null);
  };

  return (
    <>
      {sources.render(
        <SearchSource
          publish={sources.publish}
          client={client}
          projects={projects}
          query={normalized}
          history={historyTask ? history : null}
          category={category}
          archived={archived}
          composing={composing}
          cursors={cursors.at(-1)}
          open={open}
        />,
      )}
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
      >
        <DialogContent
          closeLabel={t("globalSearch.close")}
          aria-describedby={undefined}
          className="search-dialog-shell top-[12%] max-w-[44rem] -translate-y-0 gap-0 overflow-hidden p-0"
          onCloseAutoFocus={visibility.onCloseAutoFocus}
          onOpenAutoFocus={visibility.onOpenAutoFocus}
        >
          <DialogTitle className="sr-only">{t("globalSearch.title")}</DialogTitle>
          <div className="flex h-14 items-center gap-2.5 border-b border-separator pl-4 pr-14">
            <Search aria-hidden="true" className="size-4 shrink-0 text-subtle-foreground" />
            <Input
              aria-activedescendant={
                historyTask === null && selected !== undefined
                  ? `global-search-option-${String(selectedIndex)}`
                  : undefined
              }
              aria-autocomplete="list"
              aria-controls="global-search-results"
              aria-expanded={historyTask === null}
              aria-label={t("globalSearch.title")}
              autoComplete="off"
              data-global-search-input
              maxLength={1024}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                resetPages();
              }}
              onCompositionEnd={() => {
                setComposing(false);
              }}
              onCompositionStart={() => {
                setComposing(true);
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
                  const offset = event.key === "ArrowDown" ? 1 : rows.length - 1;
                  const nextRow = rows[(selectedIndex + offset) % rows.length];
                  if (nextRow !== undefined) setSelectedId(nextRow.id);
                } else if (event.key === "Enter" && selected !== undefined) {
                  event.preventDefault();
                  void activate(selected);
                }
              }}
              placeholder={t("globalSearch.placeholder")}
              ref={inputRef}
              role="combobox"
              spellCheck={false}
              value={query}
              variant="search"
            />
            {query.length > 0 ? (
              <Button
                aria-label={t("globalSearch.clear")}
                className="shrink-0 text-subtle-foreground hover:text-foreground"
                onClick={() => {
                  setQuery("");
                  resetPages();
                  inputRef.current?.focus();
                }}
                size="icon-sm"
                variant="ghost"
              >
                <CircleX className="size-3.5" />
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 border-b border-separator px-3">
            <div
              aria-label={t("globalSearch.categories")}
              className="flex items-center gap-0.5"
              role="group"
            >
              {(["all", "tasks", "history", "files"] as const).map((kind) => (
                <Button
                  aria-pressed={category === kind}
                  className="search-category-tab"
                  key={kind}
                  onClick={() => {
                    setCategory(kind);
                    resetPages();
                  }}
                  size="sm"
                  variant="ghost"
                >
                  {t(`globalSearch.${kind}`)}
                </Button>
              ))}
            </div>
            {sources.filter(resetPages)}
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
          {historyTask !== null && historySource ? (
            <SearchOccurrences
              listRef={listRef}
              onBack={() => {
                setHistory(null);
              }}
              onOpenTask={() => {
                if (history) void openTask(historyTask, history.sourceId);
              }}
              onScroll={visibility.onScroll}
              onSelect={(occurrence) => {
                if (history) void openTask(historyTask, history.sourceId, occurrence);
              }}
              query={normalized}
              search={historySource.value.occurrences}
              task={historyTask}
            />
          ) : (
            <div
              className="max-h-[min(58vh,34rem)] min-h-72 overflow-y-auto p-2"
              onScroll={visibility.onScroll}
              ref={listRef}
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
                busy={loading || opening}
                onActivate={(row) => {
                  void activate(row);
                }}
                onSelect={setSelectedId}
                query={normalized}
                rows={rows}
                selectedId={selected?.id}
              />
              {loading ? (
                <p
                  className="flex items-center justify-center gap-2 p-5 text-caption text-muted-foreground"
                  role="status"
                >
                  <LoaderCircle className="size-3.5 animate-spin" />
                  {t("globalSearch.loading")}
                </p>
              ) : null}
              {!loading && !failed && normalized && rows.length === 0 ? (
                <div
                  className="grid min-h-56 place-items-center px-6 text-center text-muted-foreground"
                  role="status"
                >
                  <div>
                    <SearchX className="mx-auto mb-3 size-6 opacity-60" />
                    <p className="text-body-small">
                      {sources.unavailable
                        ? t("serverStatus.unavailable", { ns: "settings" })
                        : t("globalSearch.empty")}
                    </p>
                  </div>
                </div>
              ) : null}
              {category !== "all" && (
                <SearchPagination
                  cursors={cursors}
                  kind={category}
                  nextCursor={nextCursor}
                  setCursors={setCursors}
                />
              )}
            </div>
          )}
          {historyTask === null ? (
            <div className="sidebar-dialog-band flex min-h-10 items-center justify-between border-t border-separator px-4 py-1.5 text-caption tabular-nums text-subtle-foreground">
              <p>{t("globalSearch.resultCount", { count: rows.length })}</p>
              <span className="ml-auto mr-3">{t("globalSearch.keyboard")}</span>
              {selected?.kind === "history" && selected.task !== undefined ? (
                <Button
                  onClick={() => {
                    if (selected.task !== undefined)
                      setHistory({ task: selected.task, sourceId: selected.sourceId });
                  }}
                  size="sm"
                  variant="ghost"
                >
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
