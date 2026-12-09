import type { AgentTurn } from "@codexly/protocol";
import { retainSnapshotTurnItems } from "./message-identity.js";

export async function readSubmittedAcpSnapshot<
  Response extends { snapshot: { runtime?: string; id: string; projectId: string } },
>(projectId: string, taskId: string, read: () => Promise<Response>): Promise<Response | undefined> {
  try {
    const response = await read();
    const { snapshot } = response;
    // 只有归属匹配时才交接完整快照，正文与事件检查点必须来自同一次读取。
    if (snapshot.runtime === "acp" && snapshot.id === taskId && snapshot.projectId === projectId) {
      return response;
    }
  } catch {
    // 首轮已有提交回执。快照读取失败时，由目标任务页按正常流程加载历史。
  }
  return undefined;
}

interface SnapshotTurns<Turn> {
  turns: readonly Turn[];
  turnsNextCursor: string | null;
}

export function mergeSnapshotTurns<
  Turn extends { id: string; items?: readonly { id: string }[] },
  Snapshot extends SnapshotTurns<Turn>,
>(
  current: SnapshotTurns<Turn>,
  incoming: Snapshot,
  mergeOverlap: (current: Turn, incoming: Turn) => Turn,
): Snapshot {
  const currentById = new Map(current.turns.map((turn) => [turn.id, turn]));
  const incomingIds = new Set(incoming.turns.map((turn) => turn.id));
  const overlap = current.turns.flatMap((turn, index) => (incomingIds.has(turn.id) ? [index] : []));
  const first = overlap.at(0);
  const last = overlap.at(-1);
  const partial = incoming.turnsNextCursor !== null && first !== undefined && last !== undefined;
  const older = partial
    ? current.turns.slice(0, first).filter((turn) => !incomingIds.has(turn.id))
    : [];
  const newer = partial
    ? current.turns.slice(last + 1).filter((turn) => !incomingIds.has(turn.id))
    : [];
  // 最新 Item 页与已加载内容连续重叠时，保留续页进度；无重叠则使用新游标补齐断线缺口。
  const retainedItemPage =
    partial &&
    incoming.turns.some((turn) => {
      const existing = currentById.get(turn.id);
      const anchor = turn.items?.[0];
      return (
        anchor !== undefined &&
        (existing?.items?.length ?? 0) > (turn.items?.length ?? 0) &&
        existing?.items?.some((item) => item.id === anchor.id)
      );
    });
  return {
    ...incoming,
    turns: [
      ...older,
      ...incoming.turns.map((turn) => {
        const existing = currentById.get(turn.id);
        return existing === undefined ? turn : mergeOverlap(existing, turn);
      }),
      ...newer,
    ],
    turnsNextCursor:
      older.length > 0 || retainedItemPage ? current.turnsNextCursor : incoming.turnsNextCursor,
  };
}

export function mergeTurnItemTimings(
  current: AgentTurn["itemTimings"],
  incoming: AgentTurn["itemTimings"],
): AgentTurn["itemTimings"] {
  if (current === undefined) return incoming;
  if (incoming === undefined) return current;
  const merged = { ...current };
  for (const [itemId, timing] of Object.entries(incoming)) {
    merged[itemId] = { ...current[itemId], ...timing };
  }
  return merged;
}

interface ReconciledTurn {
  status?: AgentTurn["status"];
  acpBackground?: true;
  startedAt?: string | null;
  completedAt?: string | null;
  id: string;
  items: {
    id: string;
    type: string;
    role?: string;
    status?: string;
    identityAliases?: readonly string[];
  }[];
  itemTimings?: AgentTurn["itemTimings"];
}

interface SnapshotState<Metadata, Turn, Item, Request extends { status: string }> {
  snapshotMetadata: Metadata | null;
  pendingRequestIds: readonly string[];
  pendingRequestsById: Readonly<Record<string, Request>>;
  turnsNextCursor: string | null;
  turnIds: readonly string[];
  turnsById: Readonly<Record<string, Turn>>;
  itemKeysByTurnId: Readonly<Record<string, readonly string[]>>;
  itemStoresByKey: ReadonlyMap<string, { read: () => Item }>;
}

export function reconstructSnapshot<Metadata, Turn, Item, Request extends { status: string }>(
  state: SnapshotState<Metadata, Turn, Item, Request>,
) {
  if (state.snapshotMetadata === null) {
    return undefined;
  }
  return {
    ...state.snapshotMetadata,
    pendingRequests: state.pendingRequestIds.flatMap((requestId) => {
      const request = state.pendingRequestsById[requestId];
      // 兼容快照遵守 HTTP Schema，只重建仍可操作的 pending 请求。
      return request?.status === "pending" ? [request] : [];
    }),
    turnsNextCursor: state.turnsNextCursor,
    turns: state.turnIds.flatMap((turnId) => {
      const turn = state.turnsById[turnId];
      if (turn === undefined) {
        return [];
      }
      // 通过宿主的条目读取接口物化正文，保留 Web 与桌面的原始条目类型。
      const items = (state.itemKeysByTurnId[turnId] ?? []).flatMap((itemKey) => {
        const item = state.itemStoresByKey.get(itemKey)?.read();
        return item === undefined ? [] : [item];
      });
      return [{ ...turn, items }];
    }),
  };
}

export function reconcileSnapshot<
  Response extends { checkpoint: { sessionId: string }; snapshot: SnapshotTurns<ReconciledTurn> },
>(
  state: SnapshotState<
    object,
    Omit<ReconciledTurn, "items">,
    ReconciledTurn["items"][number],
    { status: string }
  > & {
    checkpoint: { sessionId: string } | null;
  },
  response: Response,
): Response {
  return reconcileTaskSnapshot(state.checkpoint, () => reconstructSnapshot(state), response);
}

export function reconcileTaskSnapshot<
  Turn extends ReconciledTurn,
  Response extends {
    checkpoint: { sessionId: string };
    snapshot: SnapshotTurns<Turn> & { runtime?: string; status?: string };
  },
>(
  checkpoint: { sessionId: string } | null,
  readCurrentSnapshot: () => SnapshotTurns<Turn> | undefined,
  response: Response,
): Response {
  // 运行时重启后旧实体、过程时间和分页游标均失效；在读取旧正文前直接采用权威快照。
  if (checkpoint !== null && checkpoint.sessionId !== response.checkpoint.sessionId)
    return response;
  const current = readCurrentSnapshot();
  if (current === undefined) return response;
  const incoming = response.snapshot;
  // ACP 的空闲快照确认前台已结束。部分历史页合并时，旧前台回合不能继续冒充正在执行。
  const authoritativeTerminal =
    incoming.runtime === "acp" && (incoming.status === "idle" || incoming.status === "failed");
  const incomingIds = authoritativeTerminal
    ? new Set(incoming.turns.map(({ id }) => id))
    : undefined;
  const previous = incomingIds
    ? {
        ...current,
        turns: current.turns.map((turn) =>
          turn.status === "running" && !turn.acpBackground && !incomingIds.has(turn.id)
            ? {
                ...turn,
                status: "interrupted" as const,
                items: turn.items.map((item) =>
                  item.type === "tool" && (item.status === "pending" || item.status === "running")
                    ? { ...item, status: "interrupted" }
                    : item,
                ),
              }
            : turn,
        ),
      }
    : current;
  return {
    ...response,
    snapshot: mergeSnapshotTurns<Turn, Response["snapshot"]>(
      previous,
      incoming,
      (currentTurn, incoming) => {
        const itemTimings = mergeTurnItemTimings(currentTurn.itemTimings, incoming.itemTimings);
        return {
          ...incoming,
          // 同一运行时的空快照不能抹掉已观察到的起止时间；跨运行时仍使用权威快照。
          ...(incoming.startedAt === null && currentTurn.startedAt
            ? { startedAt: currentTurn.startedAt }
            : {}),
          ...(incoming.completedAt === null && currentTurn.completedAt
            ? { completedAt: currentTurn.completedAt }
            : {}),
          ...(itemTimings === undefined ? {} : { itemTimings }),
          items: retainSnapshotTurnItems(currentTurn.items, incoming.items, currentTurn.id),
        };
      },
    ),
  };
}
