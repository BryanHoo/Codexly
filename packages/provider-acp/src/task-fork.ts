import { createHash, randomUUID } from "node:crypto";
import { localTaskMetadata, type LocalCatalogStore, type LocalTask } from "@codexly/core";
import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";
import type { AgentItem, AgentTurn } from "@codexly/protocol";
import type { AcpConnection } from "./connection.js";
import type { AcpHistory } from "./history.js";
import { isReplaySubagentItem } from "./replay-anchor.js";

export interface ForkPoint {
  lastTurnId?: string | undefined;
  lastItemId?: string | undefined;
  idempotencyKey?: string | undefined;
}

export interface ForkDependencies {
  store: LocalCatalogStore;
  history: AcpHistory;
  attachments: HistoricalTaskAttachments;
  activeTurnId(): string | undefined;
  recover(): Promise<AcpConnection>;
  connect(): Promise<AcpConnection>;
  bind(task: LocalTask, connection: AcpConnection): void;
}

function forkId(source: string, point: ForkPoint) {
  if (!point.idempotencyKey) return randomUUID();
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "acp-task-fork",
        source,
        point.idempotencyKey,
        point.lastTurnId,
        point.lastItemId,
      ]),
    )
    .digest("hex");
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `8${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join("-");
}

const completedReplyRequired = "仅可从已完成的 Agent 回复创建任务分支";

function isAgentReply(item: AgentItem): boolean {
  return item.type === "message" && item.role === "assistant" && !isReplaySubagentItem(item);
}

function cutTurn(turn: AgentTurn, itemId: string | undefined): AgentTurn {
  // 旧调用方只传回合时，以该回合最后一条主会话回复作为分支点。
  const index =
    itemId === undefined
      ? turn.items.findLastIndex(isAgentReply)
      : turn.items.findIndex((item) => item.id === itemId && isAgentReply(item));
  if (turn.status !== "completed" || turn.acpBackground || index < 0)
    throw new Error(completedReplyRequired);
  if (index === turn.items.length - 1) return turn;
  // 回合的后续工具和消息不属于分支。只保留选定边界以前的条目与时间信息。
  const { stopReason: _stop, itemTimings, ...rest } = turn;
  const items = turn.items.slice(0, index + 1);
  return {
    ...rest,
    items,
    ...(itemTimings && {
      itemTimings: Object.fromEntries(
        items.flatMap(({ id }) => {
          const timing = itemTimings[id];
          return timing === undefined ? [] : [[id, timing]];
        }),
      ),
    }),
  };
}

/** 回放可能重建本地回合 ID，优先按原生回复身份重新核对相邻关系。 */
async function followingUser(history: AcpHistory, task: string, turn: AgentTurn) {
  const reply = turn.items.at(-1)?.id;
  // 无原生 ID 的助手分段按回合重新编号，不能用它跨回合定位。
  const stable =
    reply?.startsWith("acp:message:assistant:") &&
    !/^acp:message:assistant:(segment|local)-\d+$/.test(reply);
  let found = false;
  for await (const entry of history.entries(task)) {
    if (found) return entry.turn.acpBackground ? undefined : entry.acpMessageId;
    found =
      !entry.turn.acpBackground &&
      entry.turn.status === "completed" &&
      (entry.turn.id === turn.id || !!stable) &&
      entry.turn.items.at(-1)?.id === reply;
  }
  return undefined;
}

async function copyAttachments(
  source: string,
  target: string,
  turn: AgentTurn,
  { attachments, history }: ForkDependencies,
) {
  for (const item of turn.items) {
    if (item.type !== "message") continue;
    for (const { id } of item.attachments ?? []) {
      try {
        await attachments.forkAttachment(source, target, id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await history.cache
          .content(source)
          .forkAttachment(source, target, id, history.cache.content(target));
      }
    }
  }
}

export async function forkAcpTask(source: LocalTask, point: ForkPoint, deps: ForkDependencies) {
  const { store, history, attachments } = deps;
  if (point.lastItemId && !point.lastTurnId) throw new Error("聊天分支缺少回合标识");
  const id = forkId(source.id, point);
  // Web 与桌面共享目录。发布前持有同一分支的跨进程租约，重复请求直接读取已完成任务。
  const unlock = await history.leases?.acquire(`acp:task-fork:${id}`);
  try {
    const existing = await store.catalog("task.read", { id });
    if (existing) {
      if (existing.projectId !== source.projectId || existing.provider !== source.provider)
        throw new Error("任务分支身份冲突");
      return localTaskMetadata(existing);
    }
    const releaseSource = await history.cache.acquire(source.id);
    try {
      const activeTurnId = deps.activeTurnId();
      if (activeTurnId !== undefined && activeTurnId === point.lastTurnId)
        throw new Error(completedReplyRequired);
      let connection: AcpConnection | undefined;
      if (
        source.sessionId &&
        activeTurnId === undefined &&
        (!(await history.hasTurns(source.id)) || (await history.needsReplay(source.id)))
      ) {
        connection = await deps.recover();
      }
      const lastTurnId = point.lastTurnId ?? (await history.read(source.id)).turns.at(-1)?.id;
      if (lastTurnId === undefined) throw new Error(completedReplyRequired);
      const parentTitle = localTaskMetadata(source).title;
      const suffix = " 的复制";
      const title =
        parentTitle.slice(0, 200 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "") + suffix;
      const task: LocalTask = {
        id,
        title,
        provider: source.provider,
        projectId: source.projectId,
        cwd: source.cwd,
        sessionId: null,
        status: "idle",
        archived: false,
        pinned: false,
        updatedAt: Math.floor(Date.now() / 1000),
      };
      let count = 0;
      let boundary: { turn: AgentTurn; full: boolean } | undefined;
      let nextUserId: string | undefined;
      let whole = activeTurnId === undefined && source.status === "idle";
      async function* prefix() {
        for await (const entry of history.entries(source.id)) {
          if (boundary) {
            // 只有完整回合的最后一条回复与紧邻的下一轮开始等价，不能跨过工具、后台段或其他回复。
            if (boundary.full && !entry.turn.acpBackground) nextUserId = entry.acpMessageId;
            whole = false;
            break;
          }
          const matches = lastTurnId === entry.turn.id;
          const turn = matches ? cutTurn(entry.turn, point.lastItemId) : entry.turn;
          if (turn !== entry.turn) whole = false;
          if (matches) {
            boundary = { turn, full: turn === entry.turn };
          }
          await copyAttachments(source.id, id, turn, deps);
          count++;
          yield turn === entry.turn ? entry : turn;
        }
        if (!boundary) throw new Error("找不到要分支的历史回合");
      }

      let publishAttempted = false;
      try {
        await history.replace(id, prefix());
        if (
          source.sessionId &&
          boundary &&
          activeTurnId === undefined &&
          !(await history.forkPrefix(source.id))
        ) {
          const recovered = !!connection;
          connection ??= await deps.connect();
          const session = source.sessionId;
          if (connection.canForkSessions) {
            const last = boundary.turn.items.at(-1);
            const prefix = "acp:message:assistant:";
            const reply = last?.id.startsWith(prefix) ? last.id.slice(prefix.length) : undefined;
            let cursorId = connection.forkCursors.forkPoint(session, reply, nextUserId);
            if (
              !cursorId &&
              !whole &&
              !recovered &&
              connection.canReplaySessions &&
              source.provider !== "acp-codefree-o"
            ) {
              // resume 只恢复会话。连接重建后按需 load，重新核对分支点，不能沿用旧快照中的相邻关系。
              connection = await deps.recover();
              nextUserId = boundary.full
                ? await followingUser(history, source.id, boundary.turn)
                : undefined;
              cursorId = connection.forkCursors.forkPoint(session, reply, nextUserId);
            }
            if (cursorId || whole) {
              task.sessionId = await connection.forkSession({
                sessionId: session,
                cwd: source.cwd,
                mcpServers: [],
                ...(cursorId ? { cursorId } : {}),
              });
            }
          }
        }
        if (task.sessionId) {
          // 复制内容仅用于首屏展示。原生分支可能重新分配消息 ID，首次读取须以其回放校准快照。
          if (connection?.canReplaySessions) await history.markIncomplete(id);
        } else {
          if (source.provider === "codex")
            throw new Error("Codex 无法在此回复创建原生分支，请选择已完成回合的末尾重试");
          await history.markForkPrefix(id, count);
          await history.cache.setReplayable(id, false);
        }
        // 正文和附件全部就绪后才发布任务。目录结果未知时保留落盘内容，供幂等重试确认。
        publishAttempted = true;
        const saved = await store.catalog("task.put", task);
        if (connection && saved.sessionId) deps.bind(saved, connection);
        return localTaskMetadata(saved);
      } catch (error) {
        if (!publishAttempted) {
          await Promise.allSettled([history.deleteTask(id), attachments.deleteTask(id)]);
        }
        throw error;
      }
    } finally {
      await releaseSource();
    }
  } finally {
    await unlock?.();
  }
}
