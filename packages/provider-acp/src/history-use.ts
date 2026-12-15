import type { AcpConnection } from "./connection.js";
import { AcpStorageOccupiedError } from "./storage-lease.js";
import { AcpHistoryCorruptionError, type AcpHistory } from "./history.js";
import type { HistoricalTaskAttachments } from "@codexly/core/task-attachments";

/** Provider 的使用登记与缓存策略分离；同一任务的串行操作共用一份保护。 */
export class AcpHistoryUse {
  readonly #users = new Map<string, () => Promise<void>>();
  constructor(readonly history: AcpHistory) {}
  async retain(id: string, ephemeral = false): Promise<boolean> {
    if (ephemeral || this.#users.has(id)) return true;
    const release = await this.history.cache.acquireForRead(id);
    if (!release) return false;
    this.#users.set(id, release);
    return true;
  }
  async connect(id: string, get: () => Promise<AcpConnection>, ephemeral: boolean) {
    // 恢复会话和发送必须独占缓存，只读视图不会写入本地使用登记。
    if (!(await this.retain(id, ephemeral)))
      throw new AcpStorageOccupiedError("ACP 历史缓存正在使用");
    const agent = await get();
    if (!ephemeral) {
      const inherited = await this.history.forkPrefix(id).catch((error: unknown) => {
        // 损坏的指针仍需进入既有完整回放修复路径，修复前保守保留磁盘内容。
        if (error instanceof AcpHistoryCorruptionError) return 1;
        throw error;
      });
      await this.history.cache.setReplayable(id, agent.canReplaySessions && !inherited);
    }
    return agent;
  }
  async release(id: string): Promise<void> {
    const release = this.#users.get(id);
    if (!release) return;
    this.#users.delete(id);
    await release();
    this.history.cache.schedulePrune();
  }
  async readAttachment(originals: HistoricalTaskAttachments, task: string, id: string) {
    const original = await originals.read(task, id);
    if (original) return original;
    const release = await this.history.cache.acquireForRead(task);
    try {
      return await this.history.cache.content(task).read(task, id);
    } finally {
      await release?.();
    }
  }
  async close(): Promise<void> {
    const releases = await Promise.allSettled(
      [...this.#users.keys()].map((id) => this.release(id)),
    );
    const failures = releases.filter((entry) => entry.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((entry): unknown => entry.reason),
        "ACP 历史缓存释放失败",
      );
  }
}
