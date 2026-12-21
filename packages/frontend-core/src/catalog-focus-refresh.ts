/** 仅匹配目录列表；正文快照、工具页和队列仍使用各自的事件与订阅生命周期。 */
export function isCatalogListQuery(key: readonly unknown[], updatedAt = 0): boolean {
  if (key[0] === "task-board") return key[1] === "completed";
  if (key[0] !== "projects") return false;
  // 项目列表会访问磁盘，仅在回到前台且距上次刷新已满 30 秒时重查。任务列表照常同步。
  if (key.length === 1) return Date.now() - updatedAt >= 30_000;
  if (key[2] === "archived-tasks") return true;
  return (
    key[2] === "tasks" &&
    (key.length === 3 ||
      key[3] === "pinned" ||
      key[3] === "sidebar-filtered" ||
      key[3] === "search-source" ||
      key[3] === "timeline-recent")
  );
}

/** Web 与桌面共用事件驱动刷新：恢复窗口时补读外部提交，不引入后台定时轮询。 */
export function installCatalogFocusRefresh(
  refresh: () => void,
  windowTarget: Pick<EventTarget, "addEventListener" | "removeEventListener">,
  documentTarget: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    readonly visibilityState: string;
  },
): () => void {
  let disposed = false;
  let pending = false;
  const schedule = () => {
    if (disposed || pending || documentTarget.visibilityState !== "visible") return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (!disposed && documentTarget.visibilityState === "visible") refresh();
    });
  };
  windowTarget.addEventListener("focus", schedule);
  documentTarget.addEventListener("visibilitychange", schedule);
  return () => {
    disposed = true;
    windowTarget.removeEventListener("focus", schedule);
    documentTarget.removeEventListener("visibilitychange", schedule);
  };
}
