import { TaskAttachmentNotFoundError } from "@codexly/core/task-attachments";
import { nativeQueue } from "./native-queue.js";
import { ACP_AGENT_INSTALL_FAILED, AcpProjectCapacityError } from "@codexly/protocol";
import { AcpQueue } from "./queue.js";
import {
  TaskQueueBlockedError,
  TaskQueueOutcomeUnknownError,
  TaskQueueItemNotFoundError,
} from "@codexly/core/persistent-task-queue";
import { AcpTaskSubscriptions } from "./task-subscriptions.js";
import type { Writable } from "node:stream";
import {
  AcpAgentInstallError,
  AcpAuthenticationRequiredError,
  AcpStartupError,
  AgentModelUnavailableError,
  AgentTurnNotSubmittedError,
  HostOutput,
  type CatalogOperations,
  type LocalCatalogStore,
  type AgentProvider,
  type AgentTaskScope,
} from "@codexly/core";
import { AcpRuntime, type AcpAgentLauncher } from "./runtime.js";
import { dispatchAcpHost, hostRecord, ACP_HOST_RESPONSE_SENT } from "./host-dispatch.js";
import type { AcpLegacySettingsSource } from "./settings-store.js";

const MAX_INPUT_FRAME_BYTES = 8 * 1024 * 1024;

/** 桌面只负责启动和转发此宿主；双引擎协议与事件投影共用 Web 的 ACP 实现。 */
export class AcpHost {
  readonly runtime: AcpRuntime;
  readonly queue: AcpQueue;
  readonly #scopes = new Map<string, AgentTaskScope>();
  readonly #output: HostOutput;
  readonly #native = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  readonly #requests = new Map<number, AbortController>();
  readonly #subscriptions = new Map<string, () => void>();
  readonly #tasks = new AcpTaskSubscriptions();
  #pending: Buffer | undefined;
  #pendingBytes = 0;
  #nextId = 1;
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #finished = Promise.withResolvers<undefined>();
  get finished(): Promise<undefined> {
    return this.#finished.promise;
  }
  constructor(
    directory: string,
    output: Writable,
    launch?: AcpAgentLauncher,
    legacySource?: AcpLegacySettingsSource,
    readPreferences?: () => Promise<unknown>,
  ) {
    this.#output = new HostOutput(output, (reason) => {
      this.#fail(reason);
    });
    const store: LocalCatalogStore = {
      catalog: <K extends keyof CatalogOperations>(
        operation: K,
        payload: CatalogOperations[K][0],
      ) => this.#catalog(operation, payload) as Promise<CatalogOperations[K][1]>,
    };
    this.runtime = new AcpRuntime(
      directory,
      store,
      launch,
      legacySource,
      readPreferences,
      undefined,
      (diagnostic) => {
        this.#output.send({ diagnostic });
      },
    );
    this.queue = new AcpQueue(
      directory,
      async (project, task, input) => {
        const scope = this.#scopes.get(project);
        if (!scope) throw new Error("ACP queue scope unavailable");
        return this.runtime.startConfiguredTurn(scope, task, input);
      },
      (event, project) => {
        this.#output.send({ event, projectId: project });
      },
      nativeQueue(directory, (payload) => this.#catalog("acp.queue", payload)),
    );
  }
  get closed(): boolean {
    return this.#closed;
  }
  endInput(): boolean {
    if (!this.#pendingBytes) return true;
    process.stderr.write("ACP_HOST_TRUNCATED_INPUT\n");
    return false;
  }
  async #catalog(operation: string, payload: unknown): Promise<unknown> {
    if (this.#closed || this.#native.size >= 64) throw new Error("ACP host catalog unavailable");
    const id = this.#nextId++,
      deferred = Promise.withResolvers<unknown>();
    this.#native.set(id, deferred);
    const timer = setTimeout(() => {
      deferred.reject(new Error("ACP host catalog timeout"));
      process.stderr.write("ACP_HOST_CATALOG_TIMEOUT\n");
      // 写锁回执丢失后不能保持原 PID 接收新写入；结束宿主，让下一进程核实死亡后接管。
      if (operation === "acp.storage.claim" || operation === "acp.storage.release")
        this.#fail("storage lock response timeout");
    }, 30_000);
    try {
      if (!this.#output.send({ catalogId: id, operation, payload }))
        throw new Error("ACP host output closed");
      return await deferred.promise;
    } finally {
      clearTimeout(timer);
      this.#native.delete(id);
    }
  }
  readonly #subscribe = (provider: AgentProvider, scope: AgentTaskScope) => {
    const projectId = scope.id;
    this.#scopes.set(projectId, scope);
    if (this.#subscriptions.has(projectId)) return;
    this.#subscriptions.set(
      projectId,
      provider.subscribeEvents((event) => {
        this.#output.send({ event, projectId });
        if (event.type === "task.removed" && event.payload.reason === "deleted")
          this.#tasks.forget(projectId, event.taskId);
        if (!this.#closed && event.type === "turn.completed") {
          // 先让已排队回合接续，再回收无人查看的空闲会话，避免关闭后立即重载。
          void this.queue
            .resume(provider, projectId, event.taskId)
            .catch(() => {
              process.stderr.write("ACP_QUEUE_DISPATCH_FAILED\n");
            })
            .then(() => this.#tasks.completed(projectId, event.taskId))
            .catch(() => {
              process.stderr.write("ACP_TASK_RELEASE_FAILED\n");
            });
        }
      }),
    );
  };
  receive(chunk: Buffer): void {
    let start = 0;
    while (!this.#closed && start < chunk.length) {
      // LF 不会出现在 UTF-8 多字节字符内部。只扫描新字节，换行符本身不占帧预算。
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const size = this.#pendingBytes + (end - start);
      if (size > MAX_INPUT_FRAME_BYTES) {
        this.#fail("input frame budget exceeded");
        return;
      }
      let line: string;
      if (newline >= 0 && !this.#pending) {
        line = chunk.toString("utf8", start, end);
      } else {
        // 分片按倍数扩容，避免反复复制整帧或为每个小分片保留对象。只解码已写入的区间。
        if (!this.#pending || this.#pending.length < size) {
          const capacity = Math.max(size, this.#pending ? this.#pending.length * 2 : 256);
          const next = Buffer.allocUnsafe(Math.min(capacity, MAX_INPUT_FRAME_BYTES));
          this.#pending?.copy(next, 0, 0, this.#pendingBytes);
          this.#pending = next;
        }
        chunk.copy(this.#pending, this.#pendingBytes, start, end);
        this.#pendingBytes = size;
        if (newline < 0) return;
        line = this.#pending.toString("utf8", 0, size);
        this.#pending = undefined;
        this.#pendingBytes = 0;
      }
      start = end + 1;
      try {
        this.#accept(hostRecord(JSON.parse(line)));
      } catch {
        this.#fail("invalid input frame");
        return;
      }
    }
  }
  #accept(message: Record<string, unknown>): void {
    if (typeof message["catalogId"] === "number") {
      const pending = this.#native.get(message["catalogId"]);
      if (typeof message["error"] === "string")
        pending?.reject(new Error("ACP host catalog rejected"));
      else pending?.resolve(message["result"]);
      return;
    }
    if (typeof message["cancelId"] === "number") {
      this.#requests.get(message["cancelId"])?.abort();
      return;
    }
    const id = message["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || this.#requests.has(id))
      throw new Error("Invalid request id");
    if (this.#requests.size >= 32) {
      this.#output.send({ id, error: "ACP_HOST_CAPACITY" });
      return;
    }
    const controller = new AbortController();
    this.#requests.set(id, controller);
    void dispatchAcpHost(
      this.runtime,
      message,
      this.#subscribe,
      controller.signal,
      (snapshot, projectId) => {
        this.#output.send({ id, result: snapshot, snapshotProjectId: projectId });
      },
      this.queue,
      this.#tasks,
    )
      .then(
        (result) => {
          if (result === ACP_HOST_RESPONSE_SENT) return;
          if (message["method"] === "project.release" && typeof result === "string") {
            this.#subscriptions.get(result)?.();
            this.#subscriptions.delete(result);
            this.#scopes.delete(result);
            this.#tasks.forgetProject(result);
          }
          this.#output.send({ id, result: result ?? null });
        },
        (error: unknown) => {
          const method = message["method"];
          // 只有提交层已完成回滚，才允许桌面端把本次发送恢复为可重试。
          const startup = AcpStartupError.fromFailure(error);
          if (
            startup &&
            (method !== "prompt.start" || error instanceof AgentTurnNotSubmittedError)
          ) {
            this.#output.send({ id, error: startup.reason });
            return;
          }
          if (error instanceof TaskQueueOutcomeUnknownError) {
            this.#output.send({ id, error: "SUBMISSION_OUTCOME_UNKNOWN" });
            return;
          }
          if (
            typeof method === "string" &&
            (method.startsWith("queue.") || method === "attachment.export") &&
            error instanceof TaskAttachmentNotFoundError
          ) {
            this.#output.send({ id, error: "ATTACHMENT_NOT_FOUND" });
            return;
          }
          if (method === "queue.start" && error instanceof TaskQueueBlockedError) {
            this.#output.send({ id, error: "TURN_NOT_RUNNING" });
            return;
          }
          if (method === "queue.start" && error instanceof TaskQueueItemNotFoundError) {
            this.#output.send({ id, error: "TASK_NOT_FOUND" });
            return;
          }
          if (error instanceof AcpProjectCapacityError) {
            this.#output.send({ id, error: error.code });
            return;
          }
          if (error instanceof AcpAuthenticationRequiredError && method === "settings.preview") {
            this.#output.send({ id, error: "ACP_AUTH_REQUIRED" });
            return;
          }
          if (method === "prompt.start" && error instanceof AgentModelUnavailableError) {
            this.#output.send({ id, error: "ACP_MODEL_UNAVAILABLE" });
            return;
          }
          // 目录读取和安装都返回具体阶段与安全诊断，原始异常及 cause 留在宿主。
          if (method === "agents.list" || method === "agents.install") {
            const operation =
              method === "agents.list" ? "读取 ACP Agent 目录失败" : "ACP 宿主未能完成 Agent 安装";
            const detail = AcpAgentInstallError.from(error, operation);
            this.#output.send({ id, error: `${ACP_AGENT_INSTALL_FAILED}:${detail.message}` });
            return;
          }
          // 只发布应用类型确认的未提交状态，不能根据 agent 错误正文推断重试安全性。
          this.#output.send({
            id,
            error:
              (method === "prompt.start" || method === "turn.steer") &&
              error instanceof AgentTurnNotSubmittedError
                ? "ACP_HOST_PROMPT_NOT_SUBMITTED"
                : "ACP_HOST_REQUEST_FAILED",
          });
        },
      )
      .finally(() => {
        this.#requests.delete(id);
      })
      .catch(() => {
        this.#fail("response dispatch failed");
      });
  }
  #fail(reason: string): void {
    if (this.#closed) return;
    // stdout 本身可能不可用，此处只写宿主生成的固定原因码。
    process.stderr.write(`ACP_HOST_TRANSPORT_${reason.toUpperCase().replaceAll(" ", "_")}\n`);
    void this.close().catch(() => {
      process.stderr.write("ACP_HOST_CLEANUP_FAILED\n");
    });
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#pending = undefined;
    this.#pendingBytes = 0;
    this.#output.close();
    for (const pending of this.#native.values()) pending.reject(new Error("ACP host closed"));
    this.#native.clear();
    for (const controller of this.#requests.values()) controller.abort();
    for (const dispose of this.#subscriptions.values()) dispose();
    this.#subscriptions.clear();
    this.#tasks.stop();
    // 先关闭运行时解除在途请求，再等待订阅操作退出，避免落盘等待与关闭互锁。
    this.#closing = (async () => {
      try {
        await this.runtime.close(true);
      } finally {
        await this.#tasks.settled();
      }
    })();
    void this.#closing.then(
      () => {
        this.#finished.resolve(undefined);
      },
      () => {
        this.#finished.resolve(undefined);
      },
    );
    return this.#closing;
  }
}
