import type { AgentItem } from "@codexly/protocol";
import {
  codefreeTaskResult,
  getAcpSubagentStatus,
  isAcpSubagentItemId,
  isAcpSubagentLaunchReceipt,
  subagentPrefix,
  subagentToolText,
  type SubagentStatus,
} from "./acp-subagent-presentation.js";
import {
  codexWaitSender,
  isEmptyAntigravityList,
  parseSubagentOperation,
  type SubagentOperation,
} from "./subagent-operation.js";
import {
  getEmbeddedSubagentReference,
  type EmbeddedSubagentReference,
} from "./tool-presentation.js";

export interface SubagentSelection {
  taskId: string;
  status: SubagentStatus;
  embedded?: EmbeddedSubagentReference;
  nickname?: string;
  model?: string;
  reasoningEffort?: string;
  message?: string;
  prompt?: string;
  requestId?: string;
  origin?: string;
  acpFromTurn?: string;
  acpUntilTurn?: string;
  itemKey?: string;
  path?: string;
  operations?: { key: string; item: ToolItem }[];
  index?: number;
}
export type SubagentContextEntry = SubagentSelection & {
  progress?: ItemStore;
  children?: SubagentContextEntry[];
  attention?: boolean;
};
export interface SubagentTurn {
  anchor?: string;
  hidden: Set<string>;
  entries: SubagentContextEntry[];
}

const statusOrder: SubagentStatus[] = [
  "approval",
  "answer",
  "waiting",
  "failed",
  "declined",
  "cancelled",
  "interrupted",
  "running",
  "pending",
  "dispatched",
  "unknown",
  "idle",
  "completed",
];

export function summarizeSubagents(
  agents: readonly { status: SubagentStatus }[],
  t: (key: string, values?: Record<string, unknown>) => string,
) {
  const counts = new Map<SubagentStatus, number>();
  for (const { status } of agents) counts.set(status, (counts.get(status) ?? 0) + 1);
  return statusOrder
    .filter((status) => counts.has(status))
    .map((status) => t("subagent.states." + status) + " " + String(counts.get(status)))
    .join(" · ");
}

export function needsAttention(entry: SubagentContextEntry, includeChildren = true): boolean {
  return (
    (includeChildren && !!entry.attention) ||
    ["approval", "answer", "waiting", "failed", "declined", "interrupted"].includes(entry.status)
  );
}

type ToolItem = Extract<AgentItem, { type: "tool" }>;
interface ItemStore {
  peek: () => Item;
  subscribe?: (listener: () => void) => () => void;
}
type Item =
  | Extract<AgentItem, { type: "tool" | "acp_subagent" }>
  | {
      type: Exclude<AgentItem["type"], "tool" | "acp_subagent">;
      id: string;
      role?: string;
      text?: string;
    };
interface Request {
  status: string;
  type: string;
  requestId: string;
  acpSubagent?: { sessionId: string };
}
export interface SubagentState {
  taskId: string;
  snapshotMetadata?: { engine?: string } | null;
  turnIds: readonly string[];
  itemKeysByTurnId: Readonly<Record<string, readonly string[]>>;
  itemStoresByKey: ReadonlyMap<string, ItemStore>;
  pendingRequestsById: Readonly<Record<string, Request>>;
}
export interface SubagentIndex {
  turns: Map<string, SubagentTurn>;
  roots: SubagentContextEntry[];
  byOrigin: Map<string, SubagentContextEntry>;
}
type Signal =
  | { key: string; item: Extract<AgentItem, { type: "acp_subagent" }> }
  | { key: string; item: ToolItem; waitSender: string }
  | { key: string; item: ToolItem; op: SubagentOperation };
interface TurnSignals {
  id: string;
  hasUser: boolean;
  list: Signal[];
  replies: Map<string, string>;
  tools: Map<string, ItemStore>;
  calls: Map<string, string> | undefined;
}
interface Cache {
  items: SubagentState["itemKeysByTurnId"];
  ids: readonly string[];
  requests: SubagentState["pendingRequestsById"];
  index: SubagentIndex;
  signals: WeakMap<readonly string[], TurnSignals>;
  sources: TurnSignals[];
}

function preview(value: string | undefined) {
  return value?.slice(0, 240).replace(/\s+/gu, " ").trim() ?? "";
}

function scanTurn(state: SubagentState, id: string, keys: readonly string[]): TurnSignals {
  const list: Signal[] = [];
  const replies = new Map<string, string>();
  const tools = new Map<string, ItemStore>();
  let calls: Map<string, string> | undefined;
  let hasUser = false;
  let hasAntigravityLaunch = false;
  for (const key of keys) {
    const store = state.itemStoresByKey.get(key);
    if (!store) continue;
    const item = store.peek();
    if (item.type === "acp_subagent") {
      list.push({ key, item });
      // CodeFree O 的原生调用 ID 只在当前回合内关联，回执仍是普通文本。
      if (item.parentToolCallId)
        (calls ??= new Map()).set("acp:tool:" + item.parentToolCallId, item.sessionId);
    } else if (isAcpSubagentItemId(item.id)) {
      // 每个会话只保留最新公开回复和工具引用。思考、工具参数和原始输出永远不进预览。
      const prefix = subagentPrefix(item.id);
      if (!prefix) continue;
      if (item.type === "message" && item.role === "assistant") {
        const text = preview(item.text);
        if (text) replies.set(prefix, text);
      } else if (item.type === "tool" && !isAcpSubagentLaunchReceipt(item))
        tools.set(prefix, store);
    } else if (item.type === "message" && item.role === "user") {
      hasUser = true;
    } else if (item.type === "tool" && !isAcpSubagentLaunchReceipt(item)) {
      const waitSender = state.snapshotMetadata?.engine === "codex" && codexWaitSender(item);
      if (waitSender) {
        list.push({ key, item, waitSender });
        continue;
      }
      const op = parseSubagentOperation(item, state.taskId);
      if (op?.agents.length) {
        list.push({ key, item, op });
        if (
          state.snapshotMetadata?.engine === "acp-antigravity-acp" &&
          item.name === "Run invoke_subagent" &&
          item.status === "completed"
        )
          hasAntigravityLaunch = true;
      } else if (hasAntigravityLaunch && isEmptyAntigravityList(item)) {
        // 列表没有子会话 ID，只合并到本轮已有的委派组，不更改任何成员的状态。
        list.push({ key, item, op: { name: "agent/list", agents: [] } });
      }
    }
  }
  return { id, hasUser, list, tools, replies, calls };
}

// 追加普通项也会替换当前回合的键数组，只有委派信号变化时才通知其他回合和右栏。
function sameTurnSignals(a: TurnSignals, b: TurnSignals) {
  return (
    a.hasUser === b.hasUser &&
    a.list.length === b.list.length &&
    a.tools.size === b.tools.size &&
    a.replies.size === b.replies.size &&
    a.list.every(
      ({ item, key }, index) => item === b.list[index]?.item && key === b.list[index].key,
    ) &&
    [...a.tools].every(([key, store]) => b.tools.get(key) === store) &&
    [...a.replies].every(([key, text]) => b.replies.get(key) === text)
  );
}

// 同一任务的可见回合、右栏和弹窗共用索引。条目替换会更新所属回合的键数组，
// 正文增量不会。只检查变化的回合，不调用 read() 拼接流式文本或日志。
const projections = new WeakMap<SubagentState["itemStoresByKey"], Cache>();
export function subagentIndex(state: SubagentState): SubagentIndex {
  const {
    itemStoresByKey: stores,
    itemKeysByTurnId: items,
    pendingRequestsById: requests,
    turnIds: ids,
  } = state;
  const cached = projections.get(stores);
  if (cached?.items === items && cached.requests === requests && cached.ids === ids)
    return cached.index;
  const signals = cached?.signals ?? new WeakMap<readonly string[], TurnSignals>();
  const sources: TurnSignals[] = [];
  for (const id of ids) {
    const keys = items[id];
    if (!keys?.length) continue;
    let source = signals.get(keys);
    if (!source) {
      source = scanTurn(state, id, keys);
      const oldKeys = cached?.items[id];
      const old = oldKeys && signals.get(oldKeys);
      if (old && sameTurnSignals(source, old)) source = old;
      signals.set(keys, source);
    }
    if (source.list.length || source.tools.size || source.replies.size) sources.push(source);
  }
  const unchanged =
    cached?.requests === requests &&
    sources.length === cached.sources.length &&
    sources.every((source, i) => source === cached.sources[i]);
  const index = unchanged ? cached.index : projectSubagents(sources, state);
  projections.set(stores, { items, ids, requests, index, signals, sources });
  return index;
}

// 部分引擎会把启动回执再次编码成 JSON。只解析有界的小对象，绝不序列化完整工具输出。
function delegationResult(item: ToolItem) {
  const result = codefreeTaskResult(item);
  if (result !== undefined) return { text: result };
  const { output } = item;
  const text = subagentToolText(output);
  let data = output;
  if (text && text.length <= 8192 && text.trimStart().startsWith("{")) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      return { text };
    }
  }
  if (data && typeof data === "object" && "metadata" in data) {
    const meta = data.metadata;
    const session =
      meta && typeof meta === "object" && "sessionID" in meta ? meta.sessionID : undefined;
    return {
      session: typeof session === "string" ? session : undefined,
      text: "output" in data ? subagentToolText(data.output) : undefined,
    };
  }
  return { text };
}

function projectSubagents(sources: TurnSignals[], state: SubagentState): SubagentIndex {
  const turns = new Map<string, SubagentTurn>();
  const byOrigin = new Map<string, SubagentContextEntry>();
  const native = new Map<string, SubagentContextEntry>();
  const parents = new Map<SubagentContextEntry, string | SubagentContextEntry>();
  const threads = new Map<string, SubagentContextEntry>();
  const closed = new Set<SubagentContextEntry>();
  const byPrefix = new Map<string, SubagentContextEntry>();
  const previews = new Map<SubagentContextEntry, string>();
  const tools = new Map<SubagentContextEntry, ItemStore>();
  const assigned = new Map<SubagentContextEntry, { turn: SubagentTurn; key: string }>();
  const announcements = new Map<string, string>();
  for (const source of sources) {
    for (const { item } of source.list)
      if (item.type === "acp_subagent") announcements.set(item.sessionId, item.id);
  }
  const register = (entry: SubagentContextEntry, turn: SubagentTurn, key: string) => {
    entry.origin = JSON.stringify([key, entry.taskId]);
    entry.index = assigned.size + 1;
    assigned.set(entry, { turn, key });
    byOrigin.set(entry.origin, entry);
    return entry;
  };
  const nativeEntry = (session: string, prefix: string, turn: SubagentTurn, key: string) => {
    const entry =
      native.get(session) ??
      register(
        {
          taskId: prefix,
          embedded: { parentTaskId: state.taskId, itemId: prefix },
          status: "unknown",
        },
        turn,
        key,
      );
    native.set(session, entry);
    byPrefix.set(prefix, entry);
    // 补页可能更换首次委派的位置，旧入口仍需定位到相同会话。
    byOrigin.set(JSON.stringify([key, prefix]), entry);
    return entry;
  };
  for (const { id, hasUser, list, replies, tools: latest, calls } of sources) {
    const turn: SubagentTurn = { hidden: new Set(), entries: [] };
    if (list.length) turns.set(id, turn);
    let waitParents: Set<string> | undefined;
    for (const signal of list) {
      const { key } = signal;
      if ("waitSender" in signal) {
        waitParents ??= new Set(
          list.flatMap(({ item }) => (item.type === "acp_subagent" ? [item.parentSessionId] : [])),
        );
        if (waitParents.has(signal.waitSender)) turn.hidden.add(key);
        continue;
      }
      if (!("op" in signal)) {
        const card = signal.item;
        // Codex 重连后会从原始线程 ID 重新计数。只有新用户回合再次启动已结束的
        // 委派才切开详情，后台续写和待处理请求仍跟随当前这次委派。
        const previous = native.get(card.sessionId);
        const restart =
          previous &&
          hasUser &&
          state.snapshotMetadata?.engine === "codex" &&
          ["completed", "failed", "cancelled", "interrupted"].includes(previous.status) &&
          (card.state === "running" || card.state === "requires_action" || !!card.stopReason);
        if (restart) {
          previous.acpUntilTurn = id;
          native.delete(card.sessionId);
        }
        const entry = nativeEntry(card.sessionId, card.id, turn, key);
        if (restart) entry.acpFromTurn = id;
        parents.set(entry, native.get(card.parentSessionId) ?? card.parentSessionId);
        if (card.title) entry.nickname = card.title;
        if (card.description) entry.prompt = card.description;
        if (card.state !== undefined) {
          entry.status = getAcpSubagentStatus(card.state, card.stopReason, card.errorMessage);
          if (card.errorMessage) entry.message = card.errorMessage;
          else delete entry.message;
        }
        continue;
      }
      const { op, item } = signal;
      const embedded = getEmbeddedSubagentReference(item);
      // 只有明确的来源关联才把工具回执和原生公告归为同一项委派。昵称和任务描述不参与匹配。
      const call = calls?.get(item.id);
      const result = !call && op.agents[0]?.embedded ? delegationResult(item) : undefined;
      const session = call ?? result?.session;
      const linked = session && announcements.get(session);
      if (linked && session) {
        const entry = nativeEntry(session, linked, turn, key);
        // 原生公告可能比工具回执晚到，已打开的工具详情也要接续到原生记录。
        byOrigin.set(JSON.stringify([key, item.id]), entry);
        if (op.prompt) entry.prompt ??= op.prompt;
        (entry.operations ??= []).push({ key, item });
        turn.hidden.add(key);
        continue;
      }
      // 控制操作失败不改变子任务结论，保留原始工具和错误供排查。
      if (
        op.name !== "agent/spawn" &&
        (item.status === "failed" || item.status === "interrupted" || item.status === "declined")
      )
        continue;
      if (
        op.name === "agent/close" &&
        (item.status !== "completed" || !op.agents.every((agent) => threads.has(agent.taskId)))
      )
        continue;
      turn.hidden.add(key);
      for (const agent of op.agents) {
        const old = agent.embedded ? undefined : threads.get(agent.taskId);
        if (op.name === "agent/close" && old) {
          if (old.status === "running" || old.status === "pending")
            old.status =
              agent.status === "running" || agent.status === "pending" ? "idle" : agent.status;
          (old.operations ??= []).push({ key, item });
          delete old.progress;
          closed.add(old);
          continue;
        }
        // 列表、等待等仅更新最近一次委派。分页缺失启动记录时由第一次可用状态恢复入口。
        const first = !old || op.name === "agent/followup_task" || op.name === "agent/spawn";
        const entry = first
          ? register({ taskId: agent.taskId, status: agent.status }, turn, key)
          : old;
        if (!agent.embedded) threads.set(agent.taskId, entry);
        if (!first) byOrigin.set(JSON.stringify([key, agent.taskId]), entry);
        if (op.name === "agent/resume") closed.delete(entry);
        if (closed.has(entry)) {
          (entry.operations ??= []).push({ key, item });
          continue;
        }
        if (agent.embedded) {
          entry.embedded = agent.embedded;
          entry.itemKey = key;
        } else if (embedded?.parentTaskId === state.taskId) {
          entry.embedded = embedded;
          entry.itemKey = key;
        } else (entry.operations ??= []).push({ key, item });
        const name = agent.nickname ?? old?.nickname;
        if (name) entry.nickname = name;
        if (op.prompt && first) entry.prompt = op.prompt;
        if (op.model) entry.model = op.model;
        if (op.reasoningEffort) entry.reasoningEffort = op.reasoningEffort;
        if (entry.status !== agent.status) delete entry.message;
        entry.status = agent.status;
        const text = preview(agent.message ?? result?.text);
        if (text) entry.message = text;
        // 工具成功可能仅代表派发成功。不能把空结果和仅含元数据的回执当作执行结果。
        if (agent.embedded && item.status === "completed" && !text) entry.status = "dispatched";
        const store = state.itemStoresByKey.get(key);
        if (entry.status === "running" && store) entry.progress = store;
        else delete entry.progress;
      }
    }
    // 同一回合内公告和正文的到达顺序不固定，按本轮确定的委派归属绑定预览。
    for (const [prefix, text] of replies) {
      const entry = byPrefix.get(prefix);
      if (entry) previews.set(entry, text);
    }
    for (const [prefix, store] of latest) {
      const entry = byPrefix.get(prefix);
      if (entry) tools.set(entry, store);
    }
  }
  for (const request of Object.values(state.pendingRequestsById)) {
    if (request.status !== "pending" || !request.acpSubagent) continue;
    const entry = native.get(request.acpSubagent.sessionId);
    if (!entry || entry.requestId) continue;
    entry.requestId = request.requestId;
    // 仅预览用户可见的问题或审批原因，不带入命令参数和表单内容。
    const reason =
      "reason" in request ? request.reason : "message" in request ? request.message : undefined;
    if (typeof reason === "string") entry.message = preview(reason);
    entry.status =
      request.type === "user_input" || request.type === "mcp_elicitation" ? "answer" : "approval";
  }

  const roots: SubagentContextEntry[] = [];
  for (const [entry, { turn, key }] of assigned) {
    const parentId = parents.get(entry);
    const parent = typeof parentId === "string" ? native.get(parentId) : parentId;
    if (parentId) {
      const message = previews.get(entry);
      const progress = tools.get(entry);
      if (message && entry.status === "completed") entry.message = message;
      if (progress && entry.status === "running") entry.progress = progress;
    }
    if (parent && parent !== entry) {
      (parent.children ??= []).push(entry);
      continue;
    }
    if (!closed.has(entry) && (entry.embedded || threads.get(entry.taskId) === entry))
      roots.push(entry);
    turn.anchor ??= key;
    turn.entries.push(entry);
  }
  // 父子关系由宿主校验。缺少更早历史时先把可见的孩子当作根，加载后重新归位。
  const visit = (entry: SubagentContextEntry, path: string) => {
    if (path) entry.path = path;
    for (const child of entry.children ?? []) {
      visit(child, [path, entry.nickname].filter(Boolean).join(" / "));
      if (needsAttention(child)) entry.attention = true;
    }
  };
  for (const root of roots) visit(root, "");
  return { turns, roots, byOrigin };
}

/** 无新用户输入的续跑可能合并多个原生回合，共用第一个入口。 */
export function mergeSubagentTurns(
  turns: readonly (SubagentTurn | undefined)[],
): SubagentTurn | undefined {
  const active = turns.filter((turn) => turn !== undefined);
  if (active.length < 2) return active[0];
  const anchors = active.flatMap((turn) => (turn.anchor ? [turn.anchor] : []));
  const anchor = anchors.shift();
  return {
    ...(anchor ? { anchor } : {}),
    hidden: new Set([...anchors, ...active.flatMap((turn) => [...turn.hidden])]),
    entries: active.flatMap((turn) => turn.entries),
  };
}
