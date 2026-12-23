import { routedValues } from "./native-session-routing.js";
import { isAgentEngine, type AcpConfigOption, type AcpConfigValues } from "@codexly/protocol";
import { isAbsolute, relative, sep } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import type { LocalTask, LocalCatalogStore } from "@codexly/core";
import type { AcpSessionMetadata } from "./session-metadata.js";
import type { AcpConnection } from "./connection.js";
import type { AcpHistory } from "./history.js";
import { AcpReplay, type AcpSelectiveRepair } from "./replay.js";
import type { AcpStoredSettings } from "./settings-store.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import { applyAcpConfig } from "./configuration.js";
import { abortStartup } from "./abort-startup.js";

export type AcpRepair = boolean | AcpSelectiveRepair;
export type AcpSessionInitializer = (
  connection: AcpConnection,
  sessionId: string,
  options: AcpConfigOption[],
  saved?: AcpStoredSettings,
  modelOverrides?: AcpConfigValues,
  signal?: AbortSignal,
) => Promise<AcpConfigOption[]>;

interface Loader {
  signal?: AbortSignal;
  directoryPaths?: readonly string[];
  hasSubagentWork(sessionId: string): boolean;
  sessions: Map<string, string>;
  needsDefaults: Set<string>;
  replays: Map<string, AcpReplay>;
  ephemeral: boolean;
  repairHistory: AcpRepair;
  history: AcpHistory;
  initialization?: AcpSessionInitialization;
  agent(): Promise<AcpConnection>;
  patch(patch: Partial<LocalTask>): Promise<void>;
  store: LocalCatalogStore;
  initialize?: AcpSessionInitializer;
  modelOverrides?: AcpConfigValues;
  updated(sessionId: string, state: AcpSessionMetadata): void;
}

function isMissingCodexSession(error: unknown, sessionId: string): boolean {
  if (!(error instanceof RequestError)) return false;
  // Codex Adapter v2.6 会把原生 JSON-RPC 错误包装成 ACP internal error 的 details。
  const detail =
    error.code === -32603 &&
    typeof error.data === "object" &&
    error.data !== null &&
    "details" in error.data
      ? error.data.details
      : error.code === -32600
        ? error.message
        : undefined;
  return (
    error.code === -32002 ||
    detail === `no rollout found for thread id ${sessionId}` ||
    detail === `thread not found: ${sessionId}` ||
    (error.code === 1001 &&
      error.message ===
        `Session ${sessionId} had no messages yet and was lost when the Codex app-server restarted. Start a new session.`)
  );
}

/** 会话加载不重试 prompt；恢复绑定与默认值使用独立私有日志，不改变旧任务或配置结构。 */
export async function loadAcpSession(
  task: LocalTask,
  deferDefaults: boolean,
  source: Loader,
): Promise<AcpConnection> {
  const connection = await source.agent();
  const journal = source.ephemeral ? undefined : source.initialization;
  const publishBinding = async (sessionId: string) => {
    if (task.sessionId === sessionId) return;
    // ACP 的 session/new 可以写原生历史。发送首个 prompt 前先登记后台身份，
    // 这样另一个宿主扫描原生目录或当前进程退出后也不会把它当作聊天。
    if (source.ephemeral) {
      if (!isAgentEngine(task.provider)) throw new Error("ACP 会话引擎无效");
      await source.store.catalog("acp.session.background", {
        engine: task.provider,
        sessionId,
      });
    }
    if (task.sessionId === null) await source.patch({ sessionId });
    else if (
      !(await source.store.catalog("acp.session.rebind", {
        id: task.id,
        expectedSessionId: task.sessionId,
        sessionId,
      }))
    )
      throw new Error("ACP 会话绑定已改变，请重新加载任务");
    task = { ...task, sessionId };
  };
  const pending = await journal?.read(task);
  const rememberConfiguration = async (sessionId: string) => {
    await journal?.saveConfiguration(
      task,
      sessionId,
      connection.readSessionState(sessionId).configOptions,
    );
  };
  if (pending) {
    await publishBinding(pending.sessionId);
    if (pending.phase === "pending") source.needsDefaults.add(task.id);
  }
  const initialize = async (sessionId: string) => {
    if (!source.needsDefaults.has(task.id) || deferDefaults) return;
    const record = await journal?.read(task);
    const initialized = await source.initialize?.(
      connection,
      sessionId,
      connection.readSessionState(sessionId).configOptions,
      record?.settings,
      source.modelOverrides,
      source.signal,
    );
    if (initialized) await connection.cacheSessionConfiguration(sessionId, initialized);
    await journal?.complete(task, sessionId);
    source.needsDefaults.delete(task.id);
  };
  const bound = source.sessions.get(task.id);
  if (bound && typeof source.repairHistory === "string") return connection;
  const supportsDirectories =
    connection.initialization.agentCapabilities?.sessionCapabilities?.additionalDirectories !==
    undefined;
  const previousRoots = pending?.additionalDirectories ?? [];
  const additionalDirectories = supportsDirectories
    ? [
        ...new Set([
          ...previousRoots,
          ...(source.directoryPaths ?? []).filter((path) => {
            const fromCwd = relative(task.cwd, path);
            return (
              isAbsolute(path) &&
              (fromCwd === ".." || fromCwd.startsWith(".." + sep) || isAbsolute(fromCwd))
            );
          }),
        ]),
      ]
    : [];
  const rootsChanged = additionalDirectories.length > previousRoots.length;
  const sessionParams = {
    cwd: task.cwd,
    mcpServers: [],
    ...(additionalDirectories.length ? { additionalDirectories } : {}),
  };
  const rememberRoots = async (sessionId: string) => {
    if (rootsChanged)
      await journal?.saveAdditionalDirectories(task, sessionId, additionalDirectories);
  };
  const evicted = await source.history.cache.wasEvicted(task.id);
  if (
    bound &&
    !connection.forkCursors.pendingReplays.has(bound) &&
    !source.repairHistory &&
    !evicted &&
    (!rootsChanged ||
      !connection.canRestoreSessions ||
      connection.hasBackgroundWork(bound) ||
      source.hasSubagentWork(bound))
  ) {
    // 目录回执失败时先确认已落盘的初始化意图，再发布同一绑定；禁止创建替代会话。
    if (source.needsDefaults.has(task.id)) await journal?.prepare(task, bound);
    await publishBinding(bound);
    await initialize(bound);
    return connection;
  }
  if (task.sessionId === null) {
    source.signal?.throwIfAborted();
    const opening = connection.newSession(sessionParams);
    let session;
    try {
      session = await abortStartup(opening, source.signal);
    } catch (error) {
      if (source.signal?.aborted) {
        const engine = task.provider;
        if (!isAgentEngine(engine)) throw error;
        // 取消后迟到的原生会话不再绑定，也不能被目录扫描导入成另一条聊天。
        void opening
          .then(async ({ sessionId }) => {
            await source.store.catalog("acp.session.background", { engine, sessionId });
            await connection.closeSession(sessionId);
          })
          .catch(() => undefined);
      }
      throw error;
    }
    source.sessions.set(task.id, session.sessionId);
    source.needsDefaults.add(task.id);
    await journal?.prepare(task, session.sessionId);
    await rememberRoots(session.sessionId);
    await publishBinding(session.sessionId);
    await initialize(session.sessionId);
    await rememberConfiguration(session.sessionId);
    source.updated(session.sessionId, connection.readSessionState(session.sessionId));
  } else {
    const sessionId = bound ?? task.sessionId;
    const request = { ...sessionParams, sessionId };
    let resumed = false;
    try {
      const complete =
        !source.repairHistory &&
        task.status === "idle" &&
        (await source.history.hasCompleteHistory(
          task.id,
          task.provider === "codex" ? task.updatedAt : undefined,
        ));
      // 只支持 resume 的 Agent 仍可续聊。本地正文继续保留，只有显式修复才必须重放。
      if (complete || (!source.repairHistory && !evicted && !connection.canReplaySessions)) {
        await connection.resumeSession(request, false, source.signal);
        resumed = true;
      } else {
        const replay = new AcpReplay(
          source.history,
          task.id,
          typeof source.repairHistory === "string" ? source.repairHistory : undefined,
        );
        source.replays.set(sessionId, replay);
        try {
          await connection.resumeSession(request, true, source.signal);
          resumed = true;
          await replay.complete();
          connection.forkCursors.pendingReplays.delete(sessionId);
        } catch (error) {
          await replay.abort(error).catch(() => undefined);
          throw error;
        } finally {
          source.replays.delete(sessionId);
        }
      }
      await initialize(sessionId);
      await rememberRoots(sessionId);
      const current = connection.readSessionState(sessionId).configOptions;
      const values = routedValues(connection, current, pending?.configuration ?? {});
      if (pending?.configuration || Object.keys(values).length) {
        // 历史会话以本任务最后确认值恢复，不能被 Agent 的启动默认值或新的全局偏好覆盖。
        // 只恢复当前公布且仍合法的值；过期值留在私有记录，供选项重新出现时匹配。
        await applyAcpConfig(connection, sessionId, current, values, [], source.signal);
      } else await rememberConfiguration(sessionId);
    } catch (error) {
      if (resumed) {
        // 冷恢复已取得原生写入权，但配置或历史落盘失败时没有发布暖绑定。
        // 在释放任务锁前归还这次取得的写入权，避免另一个实例被未登记的会话占用。
        if (
          !bound &&
          !connection.hasBackgroundWork(sessionId) &&
          !source.hasSubagentWork(sessionId)
        )
          await connection.closeSession(sessionId).catch(() => undefined);
        throw error;
      }
      if (
        source.repairHistory ||
        task.provider !== "codex" ||
        !pending?.firstPromptUnsent ||
        !isMissingCodexSession(error, sessionId)
      )
        throw error;
      const replacement = await journal?.replaceUnsent(
        task,
        sessionId,
        () => source.history.hasTurns(task.id),
        async () => (await connection.newSession(sessionParams)).sessionId,
      );
      if (!replacement) throw error;
      source.sessions.set(task.id, replacement);
      source.needsDefaults.add(task.id);
      await publishBinding(replacement);
      await rememberRoots(replacement);
      await initialize(replacement);
      await rememberConfiguration(replacement);
      source.updated(replacement, connection.readSessionState(replacement));
      return connection;
    }
    // 恢复和落盘成功后再发布暖绑定，失败重试仍需经过完整恢复流程。
    source.sessions.set(task.id, sessionId);
    source.updated(sessionId, connection.readSessionState(sessionId));
  }
  return connection;
}
