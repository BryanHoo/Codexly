import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, opendir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpStorageOccupiedError, type AcpStorageLeases } from "./storage-lease.js";
import { HistoricalTaskAttachments, renameStorageFile } from "@codexly/core/task-attachments";

export const ACP_HISTORY_CACHE_BYTES = 256 * 1024 * 1024;
const SEARCH_GRACE_MS = 60_000;
const PRUNE_DELAY_MS = 1_000;
const generationFile = /^[a-f0-9-]{36}\.(jsonl|tmp)$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const busy = (error: unknown) => (error as NodeJS.ErrnoException).code === "EBUSY";

/** 只管理可重放的展示正文；原厂会话、任务目录和应用独有附件不属于缓存。 */
export class AcpHistoryCache {
  readonly #users = new Map<
    string,
    Promise<{ count: number; protectUntil: number; release: () => Promise<void> }>
  >();
  #searches = 0;
  #maintenance: ReturnType<typeof setTimeout> | undefined;
  #maintenanceAt: number | undefined;
  #maintaining: Promise<void> | undefined;
  #stoppingMaintenance: Promise<void> | undefined;
  #disconnected = false;
  constructor(
    readonly directory: string,
    readonly leases?: AcpStorageLeases,
    readonly maxBytes = ACP_HISTORY_CACHE_BYTES,
  ) {}
  #root(task: string): string {
    return join(this.directory, createHash("sha256").update(task).digest("hex"));
  }
  /** 可由 Agent 重建的大正文独立于用户附件，随所属会话缓存一并回收。 */
  content(task: string): HistoricalTaskAttachments {
    return new HistoricalTaskAttachments(join(this.#root(task), "content-attachments"));
  }
  async #lease(root: string, writer = false): Promise<() => Promise<void>> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (this.leases) {
      const release = await this.leases.acquire(
        `${writer ? "history" : "history-cache"}:${await realpath(root)}`,
      );
      return async () => {
        if (!this.#disconnected) await release();
      };
    }
    // 生产使用可恢复的 SQLite owner CAS；独立存储调用保留文件锁兼容路径。
    const path = join(root, writer ? "writer.lock" : "cache.lock");
    const file = await open(path, "wx", 0o600).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new AcpStorageOccupiedError("ACP 历史缓存正在使用");
      throw error;
    });
    return async () => {
      await file.close();
      await rm(path, { force: true });
    };
  }
  /** 其他宿主已保护缓存时仅读取已提交内容，不登记或释放对方的租约。 */
  async acquireForRead(task: string) {
    try {
      return await this.acquire(task);
    } catch (error) {
      if (error instanceof AcpStorageOccupiedError) return undefined;
      throw error;
    }
  }
  /** 持有到视图退订/运行结束，避免另一端回收分页、导出或正在执行的会话。 */
  async acquire(task: string, use?: "search"): Promise<(hit?: boolean) => Promise<void>> {
    if (this.#disconnected) throw new Error("ACP 历史缓存已关闭");
    // 首屏只申请当前会话的租约。全目录的容量统计由释放后的维护路径执行，
    // 避免先扫描其他任务，也避免在当前会话获得保护前淘汰它的正文。
    let pending = this.#users.get(task);
    if (!pending) {
      pending = this.#lease(this.#root(task)).then((release) => ({
        count: 0,
        protectUntil: 0,
        release,
      }));
      this.#users.set(task, pending);
    }
    let user;
    try {
      user = await pending;
    } catch (error) {
      if (this.#users.get(task) === pending) this.#users.delete(task);
      throw error;
    }
    user.count++;
    if (use === "search") this.#searches++;
    let released = false;
    return async (hit) => {
      if (released) return;
      released = true;
      if (use === "search") this.#searches--;
      if (hit) user.protectUntil = Date.now() + SEARCH_GRACE_MS;
      if (--user.count) return;
      // 同一 Runtime 的视图与搜索可以共享保护，不放开其他进程的互斥。
      this.#users.delete(task);
      if (this.#disconnected && this.leases) return;
      try {
        // 未命中的只读扫描不刷新全库 LRU；命中保护随策略写入，释放租约后另一端也能识别。
        if (hit !== false || user.protectUntil) await this.touch(task, user.protectUntil);
      } finally {
        await user.release();
      }
    };
  }
  /** 原生反向目录通道已断开；保留 owner 证据，由下一宿主确认本进程退出后接管。 */
  disconnect(): void {
    this.#disconnected = true;
    clearTimeout(this.#maintenance);
  }
  stopMaintenance(): Promise<void> {
    clearTimeout(this.#maintenance);
    this.#stoppingMaintenance ??= Promise.resolve(this.#maintaining).then(async () => {
      // 正常退出前执行待处理的维护。断连后不可再使用目录 RPC。
      if (this.#maintenanceAt !== undefined && !this.#disconnected) await this.#pruneInBackground();
    });
    return this.#stoppingMaintenance;
  }
  async wasEvicted(task: string): Promise<boolean> {
    try {
      await stat(join(this.#root(task), "cache-evicted"));
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }
  rebuilt(task: string): Promise<void> {
    return rm(join(this.#root(task), "cache-evicted"), { force: true });
  }
  async setReplayable(task: string, replayable: boolean, protectUntil = 0): Promise<void> {
    const root = this.#root(task);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = join(root, `${randomUUID()}.policy.tmp`);
    try {
      await writeFile(
        temporary,
        JSON.stringify({ replayable, accessedAt: Date.now(), protectUntil }),
        {
          mode: 0o600,
        },
      );
      await renameStorageFile(temporary, join(root, "cache-policy.json"));
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async #policy(root: string) {
    try {
      const path = join(root, "cache-policy.json");
      if ((await stat(path)).size > 1024) return undefined;
      const value = JSON.parse(await readFile(path, "utf8")) as {
        replayable?: unknown;
        accessedAt?: unknown;
        protectUntil?: unknown;
      };
      if (
        typeof value.replayable !== "boolean" ||
        typeof value.accessedAt !== "number" ||
        !Number.isFinite(value.accessedAt)
      )
        return undefined;
      const until = value.protectUntil;
      const protectUntil =
        typeof until === "number" && until <= value.accessedAt + SEARCH_GRACE_MS ? until : 0;
      return { replayable: value.replayable, accessedAt: value.accessedAt, protectUntil };
    } catch (error) {
      // 未知、旧版或损坏的策略均不构成“可以删除唯一历史”的证据。
      if (missing(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }
  async touch(task: string, protectUntil = 0): Promise<void> {
    const policy = await this.#policy(this.#root(task));
    if (policy)
      await this.setReplayable(
        task,
        policy.replayable,
        Math.max(protectUntil, policy.protectUntil),
      );
  }
  async #files(root: string): Promise<{ names: string[]; bytes: number }> {
    const names: string[] = [];
    let bytes = 0;
    for await (const entry of await opendir(root)) {
      if (entry.isFile() && generationFile.test(entry.name)) {
        try {
          bytes += (await stat(join(root, entry.name))).size;
          names.push(entry.name);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
    }
    bytes += await this.#contentBytes(join(root, "content-attachments"));
    return { names, bytes };
  }
  async #contentBytes(root: string, depth = 0): Promise<number> {
    let entries;
    try {
      entries = await opendir(root);
    } catch (error) {
      if (missing(error)) return 0;
      throw error;
    }
    let bytes = 0;
    for await (const entry of entries) {
      const path = join(root, entry.name);
      // 仓储只有 blobs/references/task-hash 三层；不跟随链接，不读取附件正文。
      if (entry.isDirectory() && depth < 3) bytes += await this.#contentBytes(path, depth + 1);
      else if (entry.isFile()) {
        try {
          bytes += (await stat(path)).size;
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
    }
    return bytes;
  }
  /** 归还任务租约后合并回收请求，避免在退订时扫描整个历史目录。 */
  schedulePrune(delay = PRUNE_DELAY_MS): void {
    if (this.#stoppingMaintenance || this.#disconnected) return;
    const deadline = performance.now() + delay;
    if (this.#maintenanceAt !== undefined && this.#maintenanceAt <= deadline) return;
    this.#maintenanceAt = deadline;
    this.#armMaintenance();
  }

  #armMaintenance(): void {
    if (
      this.#maintaining ||
      this.#maintenanceAt === undefined ||
      this.#stoppingMaintenance ||
      this.#disconnected
    )
      return;
    clearTimeout(this.#maintenance);
    this.#maintenance = setTimeout(
      () => {
        this.#maintenance = undefined;
        this.#maintenanceAt = undefined;
        this.#maintaining = this.#pruneInBackground().finally(() => {
          // 扫描期间释放的会话可能已被跳过，按请求安排下一轮。
          this.#maintaining = undefined;
          this.#armMaintenance();
        });
      },
      Math.max(0, this.#maintenanceAt - performance.now()),
    );
    this.#maintenance.unref();
  }

  async #pruneInBackground(): Promise<void> {
    try {
      await this.#prune();
    } catch {
      process.stderr.write("ACP_HISTORY_PRUNE_FAILED\n");
    }
  }
  /** 释放后的维护扫描小策略与文件大小，容量统计与单个会话的读取独立。 */
  async prune(): Promise<void> {
    if (this.#disconnected) return;
    if (this.#searches) {
      this.schedulePrune();
      return;
    }
    return this.#prune();
  }
  async #prune(): Promise<void> {
    try {
      await stat(this.directory);
    } catch (error) {
      // 仅目录操作或临时辅助生成从未创建历史时，不为退出清理申请数据库锁。
      if (missing(error)) return;
      throw error;
    }
    let release: () => Promise<void>;
    try {
      release = await this.#lease(join(this.directory, "cache-maintenance"));
    } catch (error) {
      if (busy(error)) return;
      throw error;
    }
    try {
      const candidates: { root: string; accessedAt: number; bytes: number }[] = [];
      let total = 0;
      for await (const entry of await opendir(this.directory)) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const root = join(this.directory, entry.name);
        const policy = await this.#policy(root);
        if (!policy?.replayable) continue;
        const { bytes } = await this.#files(root);
        total += bytes;
        if (bytes) candidates.push({ root, accessedAt: policy.accessedAt, bytes });
      }
      candidates.sort((a, b) => a.accessedAt - b.accessedAt);
      for (const candidate of candidates) {
        if (total <= this.maxBytes) break;
        let unlock: () => Promise<void>;
        try {
          unlock = await this.#lease(candidate.root);
        } catch (error) {
          if (busy(error)) continue;
          throw error;
        }
        try {
          const policy = await this.#policy(candidate.root);
          // 扫描期间另一端可能重新协商能力或访问任务，不能依据过期候选删除。
          if (!policy?.replayable || policy.accessedAt !== candidate.accessedAt) continue;
          const remaining = policy.protectUntil - Date.now();
          if (remaining > 0 && remaining <= SEARCH_GRACE_MS) {
            this.schedulePrune(remaining);
            continue;
          }
          let writer: () => Promise<void>;
          try {
            writer = await this.#lease(candidate.root, true);
          } catch (error) {
            if (busy(error)) continue;
            throw error;
          }
          try {
            const files = await this.#files(candidate.root);
            // 先留下缺失证据；即使会话仍暖绑定，下次读取也必须重放，不能只 resume。
            await writeFile(join(candidate.root, "cache-evicted"), "", { mode: 0o600 });
            await rm(join(candidate.root, "current"), { force: true });
            for (const name of files.names) await rm(join(candidate.root, name), { force: true });
            await rm(join(candidate.root, "content-attachments"), { recursive: true, force: true });
            total -= candidate.bytes;
          } finally {
            await writer();
          }
        } finally {
          await unlock();
        }
      }
    } finally {
      await release();
    }
  }
}
