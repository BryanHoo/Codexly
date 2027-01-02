import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { visibleSearchResults } from "@codexly/frontend-core/search-preview";
import type { AgentTask, Project } from "@codexly/protocol";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useContext } from "react";
import type { CodexlyClient } from "../project-query-contracts.js";
import { useSearchOccurrences } from "../use-search-occurrences.js";
import { useGlobalSearch, type SearchCategory } from "../use-global-search.js";
import { ProjectDataContext } from "./project-context-state.js";
import { usePublishSource, type PublishSource, type useServerSources } from "./server-sources.js";
import type { SearchResult } from "./search-results.js";

export type SourceCursors = ReadonlyMap<string, string>;
export type SearchPage = ReturnType<typeof useGlobalSearch> & {
  client: CodexlyClient;
  cache: QueryClient;
  occurrences: ReturnType<typeof useSearchOccurrences>;
  projects: readonly Project[];
};

export function SearchSource(
  props: Readonly<{
    client: CodexlyClient;
    projects: readonly Project[];
    query: string;
    category: SearchCategory;
    history: { task: AgentTask; sourceId: string } | null;
    archived: boolean;
    composing: boolean;
    open: boolean;
    cursors: SourceCursors | undefined;
    publish: PublishSource<SearchPage>;
  }>,
) {
  const sourceId = useServerScope()?.id ?? "local";
  const { client, projects } = useContext(ProjectDataContext) ?? props;
  const cache = useQueryClient();
  const cursor = props.cursors?.get(sourceId);
  // 定位请求与分页也保留在原查询上下文，切换同 ID 任务时不会复用另一台机器的历史页。
  const occurrences = useSearchOccurrences(
    client,
    props.history?.sourceId === sourceId ? props.history.task : null,
    props.query,
    props.open,
  );
  // 每个来源的续页令牌只交给原服务。某台机器没有下一页时，不再从它的第一页重新搜索。
  const result = useGlobalSearch(
    client,
    projects,
    props.history || (props.cursors && !cursor) ? "" : props.query,
    props.category,
    props.archived,
    props.composing,
    props.category === "tasks" ? cursor : undefined,
    props.category === "history" ? cursor : undefined,
    props.open,
    props.category === "files" ? cursor : undefined,
  );
  usePublishSource(props.publish, { ...result, client, cache, projects, occurrences });
  return null;
}

export function collectSearchResults(
  sources: ReturnType<typeof useServerSources<SearchPage>>["values"],
  category: SearchCategory,
  temporary: string,
) {
  const rows: SearchResult[] = [];
  const next = new Map<string, string>();
  const preview = category === "all";
  for (const kind of ["tasks", "history", "files"] as const) {
    if (category !== "all" && category !== kind) continue;
    const groups = sources.map(({ id: sourceId, name, value }) => {
      const cursor = value[kind].data?.nextCursor;
      if (!preview && cursor) next.set(sourceId, cursor);
      const prefix = name ? `${name} · ` : "";
      if (kind === "files") {
        return visibleSearchResults(value.files.data?.files, preview).map((file) => ({
          file,
          id: `${sourceId}:file:${file.projectId}:${file.rootPath}:${file.path}`,
          kind,
          sourceId,
          snippet: "",
          subtitle: `${prefix}${file.projectName} · ${formatDisplayPath(file.path)}`,
          title: file.name,
        }));
      }
      const names = new Map(value.projects.map((p) => [p.id, p.name]));
      return visibleSearchResults(value[kind].data?.data, preview).map(
        ({ task, occurrence, snippet }) => ({
          id: `${sourceId}:${kind}:${task.projectId}:${task.id}`,
          kind,
          sourceId,
          snippet,
          task,
          ...(occurrence === undefined ? {} : { occurrence }),
          subtitle: prefix + (names.get(task.projectId) ?? temporary),
          title: task.title,
        }),
      );
    });
    // 按各自搜索排名交错展示，避免本机结果填满分类预览，键盘顺序与渲染顺序保持一致。
    const hits: SearchResult[] = [];
    for (let index = 0; groups.some((group) => index < group.length); index++) {
      for (const group of groups) {
        const hit = group[index];
        if (hit) hits.push(hit);
      }
    }
    rows.push(...visibleSearchResults(hits, preview));
  }
  const queries = sources.flatMap(({ value }) =>
    category === "all" ? [value.tasks, value.history, value.files] : [value[category]],
  );
  const loading = sources.some(({ value }) => value.waiting) || queries.some((q) => q.isFetching);
  const failures = queries.filter(
    (q) =>
      q.isError ||
      (q.data &&
        ("unavailableEngines" in q.data
          ? q.data.unavailableEngines.length > 0
          : "failedRoots" in q.data && q.data.failedRoots.length > 0)),
  );
  return { rows, nextCursor: next.size ? next : undefined, loading, failures };
}
