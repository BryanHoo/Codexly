import { RequestError } from "@agentclientprotocol/sdk";
import {
  localTaskMetadata,
  type LocalCatalogStore,
  type LocalTask,
  type ReadAgentTaskInput,
  type AgentProviderTaskSnapshot,
} from "@codexly/core";
import type { AgentEngine } from "@codexly/protocol";
import type { AcpSessionState } from "@codexly/protocol";
import { AcpHistoryCorruptionError, type AcpHistory } from "./history.js";
import type { AcpEventProjection } from "./event-projection.js";
import type { AcpSubagentBackground } from "./subagent-background.js";
import { persistAcpTaskPreview } from "./task-preview.js";
import { hasMergedAntigravityMessage } from "./antigravity-history-messages.js";
import { hasMissingCodefreeToolDetails } from "./codefree-history-tools.js";
import type { AcpRepair } from "./session-loading.js";
import { withPublicToolTitles } from "./public-tool-title.js";

/** 异步历史准备完成后同步读取活动投影并捕获边界，不在正文与 checkpoint 之间 await。 */
export async function readAcpTaskSnapshot(
  task: LocalTask,
  input: ReadAgentTaskInput,
  source: {
    engine: AgentEngine;
    history: AcpHistory;
    store?: LocalCatalogStore;
    onPreviewRestored?(title: string): void;
    load(repairHistory?: AcpRepair): Promise<unknown>;
    warm?(): Promise<void>;
    active(): AcpEventProjection | undefined;
    background?: AcpSubagentBackground;
    needsReplay?(): Promise<boolean>;
    pending(): AgentProviderTaskSnapshot["pendingRequests"];
    contextUsage(): AgentProviderTaskSnapshot["contextUsage"];
    sessionState(): AcpSessionState | undefined;
  },
): Promise<AgentProviderTaskSnapshot> {
  const previous = source.active();
  const previousBackground = source.background?.revision;
  let external = false;
  const load = async (repairHistory: AcpRepair = false) => {
    try {
      await source.load(repairHistory);
      return true;
    } catch (error) {
      const data =
        error instanceof RequestError
          ? (error.data as { reason?: unknown; threadId?: unknown } | null)
          : null;
      // 仅匹配当前会话的 ACP 占用错误，继续展示最后一次提交的本地历史。
      if (
        task.provider !== "codex" ||
        !(error instanceof RequestError) ||
        error.code !== -32600 ||
        data?.reason !== "thread_active_writer" ||
        data.threadId !== task.sessionId
      )
        throw error;
      return false;
    }
  };
  let page = await source.history.read(task.id, input.cursor).catch(async (error: unknown) => {
    // 只修复当前投影；旧游标、普通 I/O 错误和活动回合不触发整份回放。
    if (
      input.cursor ||
      source.active() ||
      !task.sessionId ||
      !(error instanceof AcpHistoryCorruptionError)
    )
      throw error;
    input.signal?.throwIfAborted();
    // 缓存已损坏且 ACP 无法回放，保留原始错误，避免把损坏投影显示为空历史。
    if (!(await load(true))) throw error;
    return null;
  });
  if (page === null) page = await source.history.read(task.id);
  else if (!input.cursor && !previous && task.sessionId) {
    const recover = await source.needsReplay?.();
    if (recover) {
      // 只通过原会话补齐历史。流尚未完整时保留最近一次成功保存的本地快照。
      input.signal?.throwIfAborted();
      const recovered = await load(true).catch(() => undefined);
      external = recovered === false;
      if (recovered) page = await source.history.read(task.id);
    } else if (
      task.provider === "acp-antigravity-acp" &&
      task.status === "idle" &&
      page.turns.some(hasMergedAntigravityMessage)
    ) {
      // 旧缓存缺少分段。原生会话暂不可回放时，仍展示最后一次已保存的正文。
      input.signal?.throwIfAborted();
      const repaired = await load("message-boundaries").catch(() => false);
      if (repaired) page = await source.history.read(task.id);
    } else if (
      task.provider === "acp-codefree-o" &&
      task.status === "idle" &&
      page.turns.some(hasMissingCodefreeToolDetails)
    ) {
      // 原生工具 ID 可用时补回标题和编辑差异，原生连接不可用时保留缓存。
      input.signal?.throwIfAborted();
      const repaired = await load("tool-details").catch(() => false);
      if (repaired) page = await source.history.read(task.id);
    } else if (
      page.turns.length === 0 ||
      (task.provider === "codex" && input.checkWriteAccess === true)
    ) {
      external = !(await load());
      if (!external) page = await source.history.read(task.id);
    }
  }
  // 只在打开缺少标题的历史会话时补齐目录，分页和侧栏刷新无需读取聊天正文。
  if (source.store && !input.cursor && !task.title && !task.preview && page.turns.length > 0) {
    input.signal?.throwIfAborted();
    const restored = await persistAcpTaskPreview(source.store, source.history, task).catch(
      () => undefined,
    );
    if (restored?.preview) {
      task = restored;
      source.onPreviewRestored?.(localTaskMetadata(restored).title);
    }
  }
  // 读旧游标期间，历史提交可能刚好移除活动投影；重新读一次才可捕获新 checkpoint。
  if (
    !input.cursor &&
    ((previous && previous !== source.active()) ||
      previousBackground !== source.background?.revision)
  )
    page = await source.history.read(task.id);
  input.signal?.throwIfAborted();
  const projection = source.active(),
    active = projection?.visibleSnapshot(),
    sessionState = source.sessionState();
  const background = input.cursor ? [] : (source.background?.snapshots(task.id) ?? []);
  const live = [...background, ...(active && !input.cursor ? [active] : [])];
  const liveIds = new Set(live.map((turn) => turn.id));
  const turns = live.length
    ? [...page.turns.filter((turn) => !liveIds.has(turn.id)), ...live]
    : page.turns;
  const snapshot: AgentProviderTaskSnapshot = {
    runtime: "acp",
    ...(external
      ? { writeAccess: "external" as const }
      : input.checkWriteAccess && task.provider === "codex"
        ? { writeAccess: "writable" as const }
        : {}),
    ...(sessionState ? { acpSession: sessionState } : {}),
    ...localTaskMetadata(task),
    engine: source.engine,
    status:
      active?.status === "running" ? "running" : active?.status === "failed" ? "failed" : "idle",
    // 老记录在读取时兼容空标题，分页偏移和原生回放锚点仍基于原始记录。
    turns: turns.map(withPublicToolTitles),
    turnsNextCursor: page.cursor,
    contextUsage: source.contextUsage(),
    goal: null,
    plan: projection?.plan ?? null,
    pendingRequests: source.pending(),
  };
  input.snapshotRead?.capture(snapshot);
  // 只为实际打开的 Antigravity 历史会话预热。先捕获缓存快照，
  // 原生恢复由任务锁在快照返回后执行，失败时仍可正常打开历史和重新发送。
  if (
    task.provider === "acp-antigravity-acp" &&
    input.checkWriteAccess === true &&
    !input.cursor &&
    task.sessionId &&
    task.status === "idle" &&
    page.turns.length > 0
  )
    void source.warm?.();
  return snapshot;
}
