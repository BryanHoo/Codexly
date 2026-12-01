import type { CodefreeServer } from "./codefree-server.js";

/** 新会话使用最新进程，退出回收由仍引用旧进程的会话决定。 */
export class CodefreeBackends {
  readonly #lifetime = new AbortController();
  readonly #references = new Map<CodefreeServer, number>();
  #current: CodefreeServer;
  #refreshing: Promise<CodefreeServer | undefined> | undefined;
  #nextRefresh = 0;
  #closing: Promise<void> | undefined;
  onExit?: () => void;

  constructor(
    initial: CodefreeServer,
    private readonly start: (signal: AbortSignal) => Promise<CodefreeServer>,
  ) {
    this.#current = initial;
    this.#watch(initial);
  }

  get signal(): AbortSignal {
    return this.#lifetime.signal;
  }

  retain(server = this.#current) {
    this.signal.throwIfAborted();
    this.#references.set(server, (this.#references.get(server) ?? 0) + 1);
    return server;
  }

  async release(server: CodefreeServer) {
    const remaining = (this.#references.get(server) ?? 0) - 1;
    if (remaining > 0) this.#references.set(server, remaining);
    else if (this.#references.has(server)) {
      this.#references.set(server, 0);
      await this.#retire(server);
    }
  }

  async use<T>(operation: (server: CodefreeServer) => Promise<T>) {
    const server = this.retain();
    try {
      return await operation(server);
    } finally {
      await this.release(server);
    }
  }

  async refresh(
    stale: CodefreeServer,
    confirmsModel: (server: CodefreeServer) => Promise<boolean>,
  ) {
    this.signal.throwIfAborted();
    if (stale !== this.#current) return this.#current;
    if (this.#refreshing) return this.#refreshing;
    // 合并并发刷新，限制不存在的模型重复触发进程启动。
    if (Date.now() < this.#nextRefresh) return;
    this.#nextRefresh = Date.now() + 10_000;
    this.#refreshing = this.start(this.signal)
      .then(async (replacement) => {
        try {
          if (!(await confirmsModel(replacement))) return;
          this.signal.throwIfAborted();
          this.#current = replacement;
          this.#watch(replacement);
          await this.#retire(stale);
          return replacement;
        } finally {
          // 探测失败或目录暂时为空时保留仍可服务的原进程。
          if (this.#current !== replacement) await replacement.close();
        }
      })
      .finally(() => {
        this.#refreshing = undefined;
      });
    return this.#refreshing;
  }

  #watch(server: CodefreeServer) {
    this.#references.set(server, 0);
    void server.exited.then(() => {
      if (this.#current === server && !this.signal.aborted) this.onExit?.();
    });
  }

  async #retire(server: CodefreeServer) {
    if (this.#current === server || this.#references.get(server) !== 0) return;
    this.#references.delete(server);
    await server.close();
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#lifetime.abort();
    const servers = [...this.#references.keys()];
    this.#references.clear();
    this.#closing = Promise.all([
      ...servers.map((server) => server.close()),
      this.#refreshing?.catch(() => undefined),
    ]).then(() => undefined);
    return this.#closing;
  }
}
