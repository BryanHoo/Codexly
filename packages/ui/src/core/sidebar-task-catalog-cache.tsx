import type { AgentTask, AgentTaskPage } from "@codexly/protocol";
import { sidebarFilteredTaskQueryKey } from "./sidebar-filtered-task-pages.js";

type FilteredPages = Readonly<{
  pages: readonly AgentTaskPage[];
  pageParams: readonly (string | undefined)[];
}>;

// 只约束所需方法，避免两端 NodeNext/Bundler 的 QueryClient 私有类型跨包耦合。
interface CatalogCacheClient {
  cancelQueries(filters: { exact: boolean; queryKey: readonly unknown[] }): Promise<unknown>;
  invalidateQueries(filters: { exact: boolean; queryKey: readonly unknown[] }): Promise<unknown>;
  getQueriesData<T>(filters: {
    queryKey: readonly unknown[];
  }): [readonly unknown[], T | undefined][];
  getQueryData(key: readonly unknown[]): unknown;
  setQueryData<T>(
    key: readonly unknown[],
    updater: (current: T | undefined) => T | undefined,
  ): unknown;
}

/** 仅更新已存在的完整目录；取消旧读取，防止迟到响应覆盖已确认的任务操作。 */
export function patchSidebarTaskCatalog(
  client: CatalogCacheClient,
  projectId: string,
  update: (tasks: readonly AgentTask[]) => readonly AgentTask[],
  insertedTask?: AgentTask,
): void {
  // 新任务只写入匹配的第一页。已有任务就地更新，保留各页的服务端游标。
  const filteredPages = client.getQueriesData<FilteredPages>({
    queryKey: sidebarFilteredTaskQueryKey(projectId),
  });
  for (const [key, cached] of filteredPages) {
    if (!cached) continue;
    const engines = key[4];
    if (
      insertedTask !== undefined &&
      (typeof engines !== "string" || !engines.split(",").includes(insertedTask.engine ?? "codex"))
    ) {
      continue;
    }
    const pages = cached.pages.map((page, index) => {
      const data =
        insertedTask !== undefined && index > 0
          ? page.data.filter((task) => task.id !== insertedTask.id)
          : update(page.data);
      return data.length === page.data.length && data.every((task, i) => task === page.data[i])
        ? page
        : { ...page, data: [...data] };
    });
    if (pages.every((page, index) => page === cached.pages[index])) continue;
    void client.cancelQueries({ exact: true, queryKey: key });
    client.setQueryData<FilteredPages>(key, () => ({ ...cached, pages }));
  }
  invalidateSidebarTimelineRecent(client, projectId);
  const queryKey = ["projects", projectId, "tasks", "search-source"];
  void client.cancelQueries({ exact: true, queryKey });
  client.setQueryData<readonly AgentTask[]>(queryKey, (tasks) =>
    tasks === undefined ? undefined : update(tasks),
  );
  // 首次目录尚未返回时不能构造局部数据；重新启动活动查询，避免取消后永久停留在加载中。
  if (client.getQueryData(queryKey) === undefined)
    void client.invalidateQueries({ exact: true, queryKey });
}

/** 近期查询与完整目录分开缓存；写操作后只校准已启用的近期观察器，不提前读取历史。 */
export function invalidateSidebarTimelineRecent(
  client: CatalogCacheClient,
  projectId: string,
): void {
  // 变更任务后刷新对应的筛选列表，不改写服务端的分页边界。
  for (const suffix of [["timeline-recent"], ["search-source", "engines"], ["pinned", "engines"]]) {
    const queryKey = ["projects", projectId, "tasks", ...suffix];
    void client.cancelQueries({ exact: false, queryKey });
    void client.invalidateQueries({ exact: false, queryKey });
  }
}

export function upsertSidebarTaskCatalog(client: CatalogCacheClient, task: AgentTask): void {
  patchSidebarTaskCatalog(
    client,
    task.projectId,
    (tasks) => [task, ...tasks.filter((current) => current.id !== task.id)],
    task,
  );
}
