import { RequestError } from "@agentclientprotocol/sdk";
import {
  localTaskMetadata,
  type AgentProviderEventListener,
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

function isExternalAcpWriter(task: LocalTask, error: unknown): boolean {
  // thread_active_writer 是 Codex ACP Agent 的错误数据，其他 Agent 的异常沿用通用错误状态。
  if (task.provider !== "codex" || !(error instanceof RequestError) || error.code !== -32600)
    return false;
  const data = error.data as { reason?: unknown; threadId?: unknown } | null;
  return data?.reason === "thread_active_writer" && data.threadId === task.sessionId;
}

/** 异步历史准备完成后同步读取活动投影并捕获边界，不在正文与 checkpoint 之间 await。 */
export async function readAcpTaskSnapshot(
  task: LocalTask,
  input: ReadAgentTaskInput,
  source: {
    engine: AgentEngine;
    external?: boolean;
    history: AcpHistory;
    store?: LocalCatalogStore;
    onPreviewRestored?(title: string): void;
    load(repairHistory: AcpRepair, current: LocalTask, signal?: AbortSignal): Promise<unknown>;
    restore?(action: (current: LocalTask) => Promise<void>): Promise<void>;
    emit?: AgentProviderEventListener;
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
  const checkInBackground = input.checkWriteAccess === "background";
  const checkSynchronously = input.checkWriteAccess === true;
  // 工作树已被移除时只读本地快照，禁止通过历史修复或写入权检查重新加载原生会话。
  const localOnly = input.checkWriteAccess === "localOnly";
  const readOnly = localOnly || source.external;
  let writeAccess: AgentProviderTaskSnapshot["writeAccess"] = localOnly
    ? "unavailable"
    : source.external
      ? "external"
      : checkInBackground || checkSynchronously
        ? "writable"
        : undefined;
  let backgroundRepair: AcpRepair = false;
  const loadSession = (repairHistory: AcpRepair, current: LocalTask) => {
    // 后台恢复也持有任务锁，给 CodeFree 单独设时限，避免阻塞归档和删除。
    let signal = input.signal;
    if (current.provider === "acp-codefree-o") {
      const timeout = AbortSignal.timeout(20_000);
      signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
    return source.load(repairHistory, current, signal);
  };
  const load = async (repairHistory: AcpRepair = false) => {
    try {
      await loadSession(repairHistory, task);
      return true;
    } catch (error) {
      // 仅匹配当前会话的 ACP 占用错误，继续展示最后一次提交的本地历史。
      if (!isExternalAcpWriter(task, error)) throw error;
      return false;
    }
  };
  let page = await source.history.read(task.id, input.cursor).catch(async (error: unknown) => {
    // 只修复当前投影；旧游标、普通 I/O 错误和活动回合不触发整份回放。
    if (
      readOnly ||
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
  // 跨宿主只读时不恢复会话、不重放历史，也不在后台申请写入权。
  else if (!readOnly && !input.cursor && !previous && task.sessionId) {
    const recover = await source.needsReplay?.();
    const codefree = task.provider === "acp-codefree-o";
    const codex = task.provider === "codex";
    const repairTools =
      !recover &&
      codefree &&
      task.status === "idle" &&
      page.turns.some(hasMissingCodefreeToolDetails);
    if (
      checkInBackground &&
      page.turns.length > 0 &&
      ((codefree && input.summary === true && (recover || repairTools)) || (codex && recover))
    ) {
      // 已保存的正文先交付，原生回放和切换恢复连接都在后台完成。
      backgroundRepair = recover ? true : "tool-details";
      writeAccess = "checking";
    } else if (recover) {
      // 只通过原会话补齐历史。流尚未完整时保留最近一次成功保存的本地快照。
      input.signal?.throwIfAborted();
      const recovered = await load(true).catch((error: unknown) => {
        // Codex 无缓存时也要让路由收到恢复错误，才能尝试原生连接并补齐正文。
        if (checkSynchronously || (checkInBackground && codex)) throw error;
        return undefined;
      });
      if (recovered === false) writeAccess = "external";
      if (recovered === undefined && checkInBackground) writeAccess = "unavailable";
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
      else if (checkInBackground) writeAccess = "checking";
    } else if (repairTools) {
      // 原生工具 ID 可用时补回标题和编辑差异，原生连接不可用时保留缓存。
      input.signal?.throwIfAborted();
      const repaired = await load("tool-details").catch(() => false);
      if (repaired) page = await source.history.read(task.id);
      else if (checkInBackground) writeAccess = "checking";
    } else if (checkInBackground && page.turns.length > 0) {
      writeAccess = "checking";
    } else if (page.turns.length === 0 || checkSynchronously) {
      if (await load()) page = await source.history.read(task.id);
      else writeAccess = "external";
    }
  }
  // 只在打开缺少标题的历史会话时补齐目录，分页和侧栏刷新无需读取聊天正文。
  if (
    !readOnly &&
    source.store &&
    !input.cursor &&
    !task.title &&
    !task.preview &&
    page.turns.length > 0
  ) {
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
    ...(writeAccess ? { writeAccess } : {}),
    ...(sessionState ? { acpSession: sessionState } : {}),
    ...localTaskMetadata(task),
    engine: source.engine,
    status:
      active?.status === "running" ? "running" : active?.status === "failed" ? "failed" : "idle",
    // 老记录在读取时兼容空标题，分页偏移和原生回放锚点仍基于原始记录。
    turns: turns.map(withPublicToolTitles),
    turnsNextCursor: page.cursor,
    contextUsage: source.contextUsage(),
    goal: sessionState?.goal ?? null,
    plan: projection?.plan ?? null,
    pendingRequests: source.pending(),
  };
  // 重试要先拿到新的正文边界，不能排在本次未被采用的快照所启动的恢复之后。
  if (input.snapshotRead?.capture(snapshot) === false) return snapshot;
  if (writeAccess === "checking") {
    // 进程退出时上一轮缓存仍可能标记为完整。只在后台恢复前后比较历史指针，
    // 让视图补读新回合，避免复用连接再次确认写入权时循环刷新。
    let previousCursor: string | null = null;
    const publish = async (access: "writable" | "external" | "unavailable") => {
      let historyChanged = false;
      if (access === "writable" && previousCursor !== null) {
        try {
          historyChanged = previousCursor !== (await source.history.currentCursor(task.id));
        } catch {
          // 备用连接恢复后也要校验历史，读失败时保留已显示的正文。
          access = "unavailable";
        }
      }
      if (!input.signal?.aborted)
        source.emit?.({
          type: "acp.write_access.updated",
          taskId: task.id,
          payload: { access, ...(historyChanged && { historyChanged: true }) },
        });
    };
    void source
      .restore?.(async (current) => {
        input.signal?.throwIfAborted();
        if (task.provider === "codex" && (task.status !== "idle" || backgroundRepair))
          previousCursor = await source.history.currentCursor(task.id);
        try {
          const repair =
            current.sessionId === task.sessionId && current.status === "idle" && !source.active()
              ? backgroundRepair
              : false;
          try {
            await loadSession(repair, current);
          } catch (error) {
            // 旧工具详情是可选修复，回放失败后仍可尝试恢复原会话的写入权。
            if (repair !== "tool-details") throw error;
            input.signal?.throwIfAborted();
            await loadSession(false, current);
          }
        } catch (error) {
          if (!isExternalAcpWriter(current, error)) throw error;
          return publish("external");
        }
        return publish("writable");
      })
      .catch(async (error: unknown) => {
        if (input.signal?.aborted) return;
        // 路由先退订当前适配器再切换，两者共用任务锁，必须在 restore 退出后调用。
        const recovered = await input.recoverWriteAccess?.(error).catch(() => undefined);
        return publish(recovered ?? "unavailable");
      });
  }
  return snapshot;
}
