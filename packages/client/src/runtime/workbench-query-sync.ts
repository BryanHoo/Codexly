import { catalogQueryChanged } from "@codexly/frontend-core";
import type { CodexlyClient } from "../http-client.js";
import type { WorkbenchChange } from "@codexly/protocol";
import type { Query, QueryClient } from "@tanstack/react-query";

export function installWorkbenchQuerySync(
  queryClient: QueryClient,
  client: Pick<CodexlyClient, "subscribeWorkbenchChanges">,
  target: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">,
) {
  const followUps = new Set<string>();
  let disposed = false;
  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "removed") {
      followUps.delete(event.query.queryHash);
      return;
    }
    if (
      event.type !== "updated" ||
      event.query.state.fetchStatus !== "idle" ||
      !followUps.delete(event.query.queryHash)
    )
      return;
    // 在途读取可能早于变更；等其结束后合并补读一次，既不取消共享请求，也不漏掉通知。
    queueMicrotask(() => {
      if (disposed) return;
      void queryClient.invalidateQueries(
        {
          queryKey: event.query.queryKey as readonly unknown[],
          exact: true,
          refetchType: target.visibilityState === "visible" ? "active" : "none",
        },
        { cancelRefetch: false },
      );
    });
  });
  const refresh = (change: WorkbenchChange, visibilityOnly = false) => {
    if (change.type === "task-activity.changed") return;
    const predicate = ({ queryKey: key, state }: Query) => {
      if (change.type === "connections.changed" || key[0] === "server-connections") {
        return (
          key[0] === "server-connections" &&
          (change.type === "connections.changed" || change.type === "workbench.ready")
        );
      }
      if (change.type === "catalog.changed") return catalogQueryChanged(key, change);
      const questions = key[0] === "async-questions";
      const todos = key[0] === "projects" && key[2] === "todos";
      // 目录通知只刷新列表，任务详情继续通过自己的快照和事件增量更新。
      const taskCatalog =
        key[0] === "projects" &&
        key[2] === "tasks" &&
        (key.length === 3 ||
          key[3] === "sidebar-filtered" ||
          key[3] === "search-source" ||
          key[3] === "timeline-recent");
      if (change.type === "workbench.ready") {
        // WebSocket 握手不补发目录事件，断线期间队列、项目和偏好都可能改变。
        // 单纯恢复可见性时可利用隐藏期间已收到的失效标记，任务流仍由检查点恢复。
        return (
          questions ||
          todos ||
          taskCatalog ||
          ((!visibilityOnly || state.isInvalidated) &&
            catalogQueryChanged(key, {
              type: "catalog.changed",
              reset: true,
              projects: false,
              preferences: false,
              tasks: [],
              queues: [],
            }))
        );
      }
      if (change.type === "project-todos.changed") return todos && key[1] === change.projectId;
      if (change.type === "project-tasks.changed")
        return taskCatalog && key[1] === change.projectId;
      return questions && key[1] === change.projectId && key[2] === change.taskId;
    };
    for (const query of queryClient.getQueryCache().findAll({ predicate })) {
      if (query.state.fetchStatus === "fetching") followUps.add(query.queryHash);
    }
    // 后台只标记缓存失效，不发送读取请求；可见后统一补读，保留跨设备最终一致性。
    void queryClient.invalidateQueries(
      {
        predicate,
        refetchType: target.visibilityState === "visible" ? "active" : "none",
      },
      { cancelRefetch: false },
    );
  };
  const unsubscribe = client.subscribeWorkbenchChanges(refresh);
  const onVisibilityChange = () => {
    if (target.visibilityState === "visible") refresh({ type: "workbench.ready" }, true);
  };
  // Provider 级只安装一个监听和连接，分屏及多个待办观察器共用 Query 的在途请求。
  target.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    disposed = true;
    followUps.clear();
    unsubscribeCache();
    target.removeEventListener("visibilitychange", onVisibilityChange);
    unsubscribe();
  };
}
