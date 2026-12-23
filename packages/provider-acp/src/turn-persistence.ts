import type { AgentProviderEventListener, LocalCatalogStore, LocalTask } from "@codexly/core";
import { setTimeout } from "node:timers/promises";
import type { AgentTurn } from "@codexly/protocol";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { AcpEventProjection } from "./event-projection.js";
import { contentText } from "./message-projection.js";
import { AcpHistorySizeError, type AcpHistory } from "./history.js";
import { archiveOversizedTurn } from "./turn-content.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import { patchAcpLocalTask } from "./task-creation.js";

export async function activateAcpTurn(
  history: AcpHistory | undefined,
  store: LocalCatalogStore,
  ephemeral: Map<string, LocalTask>,
  task: LocalTask & { sessionId: string },
  initialization?: AcpSessionInitialization,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await patchAcpLocalTask(store, ephemeral, task.id, {
    status: "active",
    updatedAt: Math.floor(Date.now() / 1000),
  });
  try {
    signal?.throwIfAborted();
    // 先确认运行状态已落盘，再关闭空会话恢复窗口，随后才向 Agent 发送首发。
    if (task.provider === "codex") {
      await history?.markTurnPending(task.id);
      await initialization?.markFirstPrompt(task, task.sessionId);
    }
    signal?.throwIfAborted();
  } catch (error) {
    await patchAcpLocalTask(store, ephemeral, task.id, { status: "idle" });
    throw error;
  }
}

export function persistAcpTurn(
  history: AcpHistory,
  projection: AcpEventProjection,
  final: AgentTurn,
  prompt: ContentBlock[],
  idle: () => Promise<void>,
): () => Promise<AgentTurn> {
  const id = projection.taskId;
  const userText = prompt.map(contentText).join("");
  const fingerprint = projection.content.fingerprint(final, userText);
  return prepareAcpHistoryCommit(
    history,
    projection,
    final,
    // 保存 Agent 回执身份，恢复时可准确合并同一条发送记录及随后到达的输出。
    (turn) =>
      history.append(
        id,
        turn,
        userText,
        fingerprint,
        final.status === "failed",
        projection.acpMessageId,
      ),
    idle,
  );
}

/** 只重试可能由短暂存储竞争引起的错误，不重发 ACP prompt。 */
async function retryAcpHistoryWrite(write: () => Promise<void>): Promise<void> {
  for (const delay of [25, 100, 0]) {
    try {
      await write();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (
        !delay ||
        !code ||
        !["EAGAIN", "EBUSY", "EINTR", "EMFILE", "ENFILE", "ETIMEDOUT"].includes(code)
      )
        throw error;
      await setTimeout(delay);
    }
  }
}

function acpHistoryWriteMessage(error: unknown): string {
  switch ((error as NodeJS.ErrnoException | null | undefined)?.code) {
    case "ENOSPC":
    case "EDQUOT":
      return "存储空间不足，暂不能保存对话。请释放磁盘空间后继续。";
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "对话存储不可写。请检查应用数据目录的权限后继续。";
    default:
      return "暂不能保存对话。请检查应用数据目录是否可写后继续。";
  }
}

/** 附件只组装一次；历史已提交但目录更新失败时，后续只补写目录。 */
export function prepareAcpHistoryCommit(
  history: AcpHistory,
  projection: AcpEventProjection,
  final: AgentTurn,
  append: (turn: AgentTurn) => Promise<void>,
  idle: () => Promise<void>,
): () => Promise<AgentTurn> {
  let stored: AgentTurn | undefined;
  let committed = false;
  const id = projection.taskId;
  const storage = history.cache.content(id);
  return async () => {
    try {
      let turn = (stored ??= await projection.content.materialize(final, storage, id));
      if (!committed) {
        try {
          await retryAcpHistoryWrite(() => append(turn));
        } catch (error) {
          // 容量错误在写入前确定，原样重试不会成功。替换待提交记录后仍复用原来的回合 ID。
          if (!(error instanceof AcpHistorySizeError)) throw error;
          turn = await archiveOversizedTurn(turn, storage, id);
          stored = turn;
          await retryAcpHistoryWrite(() => append(turn));
        }
        committed = true;
      }
      await retryAcpHistoryWrite(idle);
      return turn;
    } catch (error) {
      throw new Error(acpHistoryWriteMessage(error), { cause: error });
    }
  };
}

export async function settleAcpTurn(
  history: AcpHistory,
  projection: AcpEventProjection,
  final: AgentTurn,
  prompt: ContentBlock[],
  ephemeral: boolean,
  idle: () => Promise<void>,
  failed: Map<string, () => Promise<void>>,
  active: Map<string, AcpEventProjection>,
): Promise<void> {
  if (ephemeral) {
    projection.publishCompletion(final);
    return;
  }
  const id = projection.taskId;
  const persist = persistAcpTurn(history, projection, final, prompt, idle);
  const commit = async () => {
    const stored = await persist();
    // 持久化完成后先释放运行态，再允许订阅者处理队列。
    failed.delete(id);
    active.delete(id);
    projection.publishCompletion(stored);
  };
  try {
    await commit();
  } catch (error) {
    failed.set(id, commit);
    projection.storageFailed(error instanceof Error ? error.message : "暂不能保存对话。");
  }
}

export function publishAcpTurnPreparation(taskId: string, emit: AgentProviderEventListener) {
  emit({ type: "task.status_updated", taskId, payload: { status: "running" } });
  return () => {
    emit({ type: "task.status_updated", taskId, payload: { status: "idle" } });
  };
}
