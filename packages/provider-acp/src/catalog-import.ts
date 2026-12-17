import { workspaceRealpath } from "./workspace-path.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { methods } from "@agentclientprotocol/sdk/unstable";
import type { LocalCatalogStore, LocalTask } from "@codexly/core";
import type { AgentEngine } from "@codexly/protocol";
import type { AcpConnection } from "./connection.js";

/** 只读取 ACP 目录，不加载正文或创建会话；旧绑定和用户管理状态始终优先。 */
export async function importAcpCatalog(
  engine: AgentEngine,
  connection: AcpConnection,
  store: LocalCatalogStore,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!connection.initialization.agentCapabilities?.sessionCapabilities?.list)
    throw new Error("ACP agent 不支持历史目录发现");
  const [projects, bindings, background] = await Promise.all([
    store.catalog("project.list", undefined),
    store.catalog("task.bindings", undefined),
    store.catalog("acp.session.background.list", { engine }),
  ]);
  if (bindings.length > 100_000) throw new Error("ACP 目录迁移超过任务预算");
  // 键表示已知会话，值表示是否由目录自动导入。
  const known = new Map(
    bindings
      .filter((task) => task.provider === engine && task.sessionId)
      .map((task) => [task.sessionId, task.id.startsWith("acp-import-")] as const),
  );
  // 即使 Agent 在 session/close 后保留原生记录，也跳过此前登记的辅助会话。
  for (const sessionId of background) known.set(sessionId, false);
  // 精确命中不访问文件系统。别名索引仅在本次导入有效，避免跨次复用已变更的链接。
  const exact = Map.groupBy(projects, (project) => project.path);
  const resolved = new Map<string, string | undefined>();
  const resolveOnce = async (path: string) => {
    if (!resolved.has(path)) resolved.set(path, await workspaceRealpath(path));
    return resolved.get(path);
  };
  let aliases: Map<string, string | null> | undefined;
  async function matchProject(cwd: string) {
    const matches = exact.get(cwd);
    if (matches || !projects.length)
      return { cwd, projectId: matches?.length === 1 ? (matches[0]?.id ?? null) : null };
    const path = await resolveOnce(cwd);
    if (!path) return { cwd, projectId: null };
    if (!aliases) {
      aliases = new Map();
      for (const project of projects) {
        signal?.throwIfAborted();
        const root = await resolveOnce(project.path);
        if (root) aliases.set(root, aliases.has(root) ? null : project.id);
      }
    }
    const projectId = aliases.get(path) ?? null;
    return { cwd: projectId === null ? cwd : path, projectId };
  }
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let discovered = 0;
  do {
    signal?.throwIfAborted();
    const page = await connection.transport.agent.request(
      methods.agent.session.list,
      cursor ? { cursor } : {},
      signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined,
    );
    for (const session of page.sessions) {
      signal?.throwIfAborted();
      if (++discovered > 100_000) throw new Error("ACP 目录迁移超过任务预算");
      // 旧版把子代理导入成了独立任务。仅隐藏自动导入的旧绑定，保留用户创建的任务和原生历史。
      if (engine === "acp-codefree-o" && session._meta?.["parentID"]) {
        const { sessionId } = session;
        if (known.get(sessionId)) {
          await store.catalog("acp.session.background", { engine, sessionId });
          known.set(sessionId, false);
        }
        continue;
      }
      if (known.has(session.sessionId)) continue;
      if (!session.sessionId || !isAbsolute(session.cwd))
        throw new Error("ACP 历史会话身份或工作目录无效");
      const workspace = await matchProject(session.cwd);
      signal?.throwIfAborted();
      const date = session.updatedAt ? Date.parse(session.updatedAt) : NaN;
      const task: LocalTask = {
        id: `acp-import-${engine}-${createHash("sha256").update(session.sessionId).digest("hex")}`,
        provider: engine,
        sessionId: session.sessionId,
        ...workspace,
        title: session.title ?? "",
        pinned: false,
        archived: false,
        status: "idle",
        // 原生时间未知使用目录的0哨兵，不把导入时刻伪装成旧会话活动时间。
        updatedAt: Number.isFinite(date) ? date / 1000 : 0,
      };
      // 共享仓储 task.put 是 INSERT ... ON CONFLICT DO NOTHING，重试不会覆盖用户修改。
      await store.catalog("task.put", task);
      known.set(session.sessionId, true);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (cursors.has(cursor) || cursors.size >= 10_000) throw new Error("ACP 历史目录分页无进展");
      cursors.add(cursor);
    }
  } while (cursor);
}
