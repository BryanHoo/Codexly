import {
  taskEngine,
  type AgentEngine,
  type AgentTask,
  type AgentTaskPage,
} from "@codexly/protocol";

export type SidebarTimelineRecent = Readonly<{
  tasks: readonly AgentTask[];
  hasEarlier: boolean;
  earlierCount: number | null;
  earlierCountsByEngine?: Readonly<Partial<Record<AgentEngine, number>>>;
}>;

/** 页面按更新时间降序；遇到历史边界立即停读，不能为计算总数追踪更早的游标。 */
export async function loadSidebarTimelineRecent(
  loadPage: (cursor: string | undefined) => Promise<AgentTaskPage>,
  since: number,
): Promise<SidebarTimelineRecent> {
  const tasks = new Map<string, AgentTask>();
  const earlier = new Map<string, AgentEngine>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    if (cursors.size >= 1000 || tasks.size > 10000)
      throw Error("Recent task pagination exceeds the limit");
    const page = await loadPage(cursor);
    for (const task of page.data) {
      if (Date.parse(task.updatedAt) >= since) {
        if (!tasks.has(task.id)) tasks.set(task.id, task);
      } else if (!earlier.has(task.id)) {
        earlier.set(task.id, taskEngine(task));
      }
    }
    if (page.nextCursor === null || earlier.size > 0) {
      // 完整计数只保存每个引擎的数量，连接状态变化时无须重读分页。
      const earlierCountsByEngine: Partial<Record<AgentEngine, number>> = {};
      if (page.nextCursor === null)
        for (const engine of earlier.values())
          earlierCountsByEngine[engine] = (earlierCountsByEngine[engine] ?? 0) + 1;
      return {
        tasks: [...tasks.values()],
        hasEarlier: earlier.size > 0,
        earlierCount: page.nextCursor === null ? earlier.size : null,
        ...(page.nextCursor === null ? { earlierCountsByEngine } : {}),
      };
    }
    if (cursors.has(page.nextCursor))
      throw Error("Recent task pagination returned a repeated cursor");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
