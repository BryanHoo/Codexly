import { randomUUID } from "node:crypto";
import { AgentTurnNotSubmittedError } from "./agent-provider.js";
import { acpSteeringMessageId } from "@codexly/protocol/acp-capabilities";

import type {
  AgentProvider,
  AgentProviderTurnInput,
  AgentQueueRecord,
  AgentQueueRepository,
} from "./index.js";
import type {
  AgentMessageAttachment,
  AgentPromptInput,
  AgentQueuedSubmission,
  AgentQueuedSubmissionStatus,
  AgentTaskSettings,
  AgentTurn,
} from "@codexly/protocol";

/** 附件生命周期由平台适配；调度与幂等恢复由 Web 和桌面宿主共用。 */
interface QueueAttachmentStore {
  read(
    projectId: string,
    id: string,
    taskId?: string,
  ): Promise<{ attachment: AgentMessageAttachment }>;
  retainQueue(
    projectId: string,
    ids: readonly string[],
    queueId: string,
    replace?: boolean,
  ): Promise<void>;
  releaseQueue(projectId: string, queueId: string): Promise<void>;
  startQueue(projectId: string, queueId: string, turnId: string): Promise<void>;
}

export class TaskQueueBlockedError extends Error {
  public constructor() {
    super("Task queue is blocked by an edited or unresolved submission");
    this.name = "TaskQueueBlockedError";
  }
}

export class TaskQueueItemNotFoundError extends Error {
  public constructor() {
    super("Queued submission was not found");
    this.name = "TaskQueueItemNotFoundError";
  }
}

export type QueueRuntime = Readonly<{
  eventStream: {
    publish(event: {
      type: "queue.changed";
      taskId: string;
      payload: Record<string, never>;
    }): unknown;
  };
  projectId: string;
  provider: AgentProvider;
  taskId: string;
}>;

type QueueTask = Pick<QueueRuntime, "projectId" | "taskId">;

export type PersistentTaskQueueOptions = Readonly<{
  attachmentStore: QueueAttachmentStore;
  reconcileAttachments?: (task: QueueTask) => Promise<void>;
  startTurn?: (runtime: QueueRuntime, input: AgentProviderTurnInput) => Promise<AgentTurn>;
  readTaskSettings?: (projectId: string, taskId: string) => Promise<AgentTaskSettings>;
  repository: AgentQueueRepository;
  resolveProviderInput: (
    projectId: string,
    input: AgentPromptInput,
    provider: QueueRuntime["provider"],
    taskId: string,
  ) => Promise<
    Readonly<{ attachmentIds: readonly string[]; providerInput: AgentProviderTurnInput }>
  >;
}>;

export class TaskQueueOutcomeUnknownError extends TaskQueueBlockedError {}

type QueueInput = AgentPromptInput | ((current?: AgentQueueRecord) => Promise<AgentPromptInput>);

export class PersistentTaskQueue {
  readonly #attachmentStore: QueueAttachmentStore;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #startResults = new Map<string, AgentTurn>();
  readonly #startTurn: PersistentTaskQueueOptions["startTurn"];
  readonly #readTaskSettings: PersistentTaskQueueOptions["readTaskSettings"];
  readonly #repository: AgentQueueRepository;
  readonly #reconcileAttachments: PersistentTaskQueueOptions["reconcileAttachments"];
  readonly #resolveProviderInput: PersistentTaskQueueOptions["resolveProviderInput"];

  public constructor(options: PersistentTaskQueueOptions) {
    this.#attachmentStore = options.attachmentStore;
    this.#readTaskSettings = options.readTaskSettings;
    this.#startTurn = options.startTurn;
    if (!this.#startTurn && !this.#readTaskSettings)
      throw new Error("Missing queue execution configuration");
    this.#repository = options.repository;
    this.#reconcileAttachments = options.reconcileAttachments;
    this.#resolveProviderInput = options.resolveProviderInput;
  }

  public async add(
    runtime: QueueRuntime,
    input: QueueInput,
    clientUserMessageId: string,
  ): Promise<AgentQueuedSubmission> {
    // 入队和附件保留必须与终态续发互斥，避免刚写入的记录提前被消费。
    return this.#withAttachmentReconciliation(runtime, async () => {
      const storedInput = await this.#prepareInput(runtime, input);
      const record = await this.#repository.addQueue({
        clientUserMessageId,
        id: randomUUID(),
        input: storedInput,
        projectId: runtime.projectId,
        status: "queued",
        taskId: runtime.taskId,
      });
      await this.#attachmentStore.retainQueue(
        runtime.projectId,
        storedInput.attachments.map(({ id }) => id),
        record.id,
      );
      this.#publishChanged(runtime);
      return this.#mapRecord(record);
    });
  }

  public async delete(runtime: QueueRuntime, queuedSubmissionId: string): Promise<boolean> {
    return this.#withAttachmentReconciliation(runtime, async () => {
      const deleted = await this.#repository.deleteQueue(
        runtime.projectId,
        runtime.taskId,
        queuedSubmissionId,
      );
      if (deleted) {
        this.#startResults.delete(queuedSubmissionId);
        await this.#attachmentStore.releaseQueue(runtime.projectId, queuedSubmissionId);
        this.#publishChanged(runtime);
        // 删除可能解除队首阻塞，在同一任务锁内按现有规则检查会话是否可以续发。
        await this.#startNextUnlocked(runtime).catch(() => {
          // 后续投递失败时保留队列的恢复状态，已持久化的删除仍返回成功。
        });
      }
      return deleted;
    });
  }

  public async list(runtime: QueueRuntime): Promise<readonly AgentQueuedSubmission[]> {
    const records = await this.#repository.listQueue(runtime.projectId, runtime.taskId);
    return Promise.all(records.map((record) => this.#mapRecord(record)));
  }

  public async reorder(
    runtime: QueueRuntime,
    queuedSubmissionIds: readonly string[],
  ): Promise<void> {
    await this.withTaskLock(runtime, async () => {
      await this.#repository.reorderQueue(runtime.projectId, runtime.taskId, queuedSubmissionIds);
      this.#publishChanged(runtime);
    });
  }

  /** 相邻移动也在任务锁内读取最新顺序，避免并发点击覆盖另一次移动。 */
  public async move(runtime: QueueRuntime, id: string, offset: -1 | 1): Promise<boolean> {
    return this.withTaskLock(runtime, async () => {
      const records = await this.#repository.listQueue(runtime.projectId, runtime.taskId);
      const ids = records.map((record) => record.id),
        index = ids.indexOf(id),
        target = index + offset;
      if (index < 0 || target < 0 || target >= ids.length) return false;
      const current = ids[index],
        neighbor = ids[target];
      if (!current || !neighbor) return false;
      [ids[index], ids[target]] = [neighbor, current];
      await this.#repository.reorderQueue(runtime.projectId, runtime.taskId, ids);
      this.#publishChanged(runtime);
      return true;
    });
  }

  public async start(
    runtime: QueueRuntime,
    queuedSubmissionId?: string,
    expectedTurnId?: string,
  ): Promise<AgentTurn> {
    const turn = await this.#withAttachmentReconciliation(runtime, () =>
      this.#startUnlocked(runtime, queuedSubmissionId, true, expectedTurnId),
    );
    if (turn === undefined) {
      throw new TaskQueueItemNotFoundError();
    }
    return turn;
  }

  public async startNext(runtime: QueueRuntime): Promise<void> {
    await this.#withAttachmentReconciliation(runtime, () => this.#startNextUnlocked(runtime));
  }

  async #startNextUnlocked(runtime: QueueRuntime): Promise<void> {
    const selected = this.#repository.nextQueue
      ? await this.#repository.nextQueue(runtime.projectId, runtime.taskId)
      : (await this.#repository.listQueue(runtime.projectId, runtime.taskId))[0];
    if (selected?.status === "queued") await this.#deliver(runtime, selected, false);
  }

  public async update(
    runtime: QueueRuntime,
    queuedSubmissionId: string,
    input: QueueInput,
    status: AgentQueuedSubmissionStatus,
  ): Promise<AgentQueuedSubmission> {
    return this.#withAttachmentReconciliation(runtime, async () => {
      const current = (await this.#repository.listQueue(runtime.projectId, runtime.taskId)).find(
        (record) => record.id === queuedSubmissionId,
      );
      if (current?.execution !== undefined) throw new TaskQueueBlockedError();
      if (!current) throw new TaskQueueItemNotFoundError();
      const storedInput = await this.#prepareInput(runtime, input, current);
      const record = await this.#repository.updateQueue(
        runtime.projectId,
        runtime.taskId,
        queuedSubmissionId,
        storedInput,
        status,
      );
      if (record === undefined) throw new TaskQueueItemNotFoundError();
      await this.#attachmentStore.retainQueue(
        runtime.projectId,
        storedInput.attachments.map(({ id }) => id),
        queuedSubmissionId,
        true,
      );
      this.#publishChanged(runtime);
      // 先固定保存结果，再恢复队首；启动可能立即完成并释放附件，不能事后读取附件元数据。
      const submission = await this.#mapRecord(record);
      if (status === "queued") await this.#startNextUnlocked(runtime);
      return submission;
    });
  }

  async #prepareInput(
    runtime: QueueRuntime,
    input: QueueInput,
    current?: AgentQueueRecord,
  ): Promise<AgentPromptInput> {
    // 文件宿主在任务锁内直接保存已校验的附件，入队时无需提前导出正文。
    if (typeof input === "function") return input(current);
    const { attachmentIds } = await this.#resolveProviderInput(
      runtime.projectId,
      input,
      runtime.provider,
      runtime.taskId,
    );
    return { ...input, attachments: attachmentIds.map((id) => ({ id })) };
  }

  async #mapRecord(record: AgentQueueRecord): Promise<AgentQueuedSubmission> {
    const attachments = await Promise.all(
      record.input.attachments.map(
        async ({ id }) =>
          (await this.#attachmentStore.read(record.projectId, id, record.taskId)).attachment,
      ),
    );
    return {
      attachments,
      clientUserMessageId: record.clientUserMessageId,
      id: record.id,
      skills: record.input.skills,
      status: record.status,
      text: record.input.text,
    };
  }

  #publishChanged(runtime: QueueRuntime): void {
    runtime.eventStream.publish({ payload: {}, taskId: runtime.taskId, type: "queue.changed" });
  }

  async #startUnlocked(
    runtime: QueueRuntime,
    queuedSubmissionId?: string,
    allowSteer = true,
    expectedTurnId?: string,
    retryRejectedSteer = true,
  ): Promise<AgentTurn | undefined> {
    const records = await this.#repository.listQueue(runtime.projectId, runtime.taskId);
    const selectedIndex =
      queuedSubmissionId === undefined
        ? 0
        : records.findIndex((record) => record.id === queuedSubmissionId);
    if (selectedIndex < 0) return undefined;
    const editingIndex = records.findIndex((record) => record.status === "editing");
    if (editingIndex >= 0 && selectedIndex >= editingIndex) throw new TaskQueueBlockedError();
    const selected = records[selectedIndex];
    if (selected?.status !== "queued") throw new TaskQueueBlockedError();
    return this.#deliver(runtime, selected, allowSteer, expectedTurnId, retryRejectedSteer);
  }

  async #deliver(
    runtime: QueueRuntime,
    selected: AgentQueueRecord,
    allowSteer: boolean,
    expectedTurnId?: string,
    retryRejectedSteer = true,
  ): Promise<AgentTurn | undefined> {
    const recovered =
      selected.execution?.state === "started"
        ? selected.execution.turn
        : this.#startResults.get(selected.id);
    if (recovered !== undefined) return this.#finishStart(runtime, selected, recovered);
    // Provider 响应丢失时执行结果未知，不能重新投递；持久标记在重启后仍阻止重复执行。
    if (selected.execution !== undefined) throw new TaskQueueOutcomeUnknownError();
    const task = await runtime.provider.readTask(runtime.taskId);
    // 历史按时间升序排列；旧会话可能残留未完成标记，活动目标与两端输入框一致取最新回合。
    const running = task?.turns.findLast((turn) => turn.status === "running");
    const startConfiguredTurn = runtime.provider.startConfiguredTurn?.bind(runtime.provider);
    // 从队列引导也必须绑定调用时的回合，不能把迟到请求投递到后来启动的回合。
    if (expectedTurnId !== undefined && running?.id !== expectedTurnId)
      throw new TaskQueueBlockedError();
    // 手动立即发送由服务端选择 start/steer；自动出队不得打断正在运行的新回合。
    if (running !== undefined && !allowSteer) return undefined;
    // ACP 只有在活动会话明确声明扩展时才允许从队列引导。
    if (
      running !== undefined &&
      (startConfiguredTurn || this.#startTurn) &&
      task?.acpSession?.canSteer !== true
    )
      throw new TaskQueueBlockedError();
    const { providerInput } = await this.#resolveProviderInput(
      runtime.projectId,
      selected.input,
      runtime.provider,
      runtime.taskId,
    );
    const settings =
      this.#startTurn || startConfiguredTurn
        ? undefined
        : await this.#readTaskSettings?.(runtime.projectId, runtime.taskId);
    // 结果缓存只覆盖持久化故障窗口；达到上限时暂停新启动，避免持续故障耗尽内存。
    if (this.#startResults.size >= 1_000) throw new TaskQueueBlockedError();
    if (!(await this.#repository.setQueueExecution(selected, { state: "starting" }, !allowSteer))) {
      throw new TaskQueueBlockedError();
    }
    let turn: AgentTurn;
    if (running !== undefined) {
      try {
        await runtime.provider.steerTurn(
          runtime.taskId,
          running.id,
          task?.acpSession?.canSteer === true
            ? {
                ...providerInput,
                steeringMessageId: acpSteeringMessageId(running.id, "queue", selected.id),
              }
            : providerInput,
        );
      } catch (error) {
        // 只有明确未提交才能释放占用；断线、超时等未知结果继续阻塞，避免重复发送。
        if (!(error instanceof AgentTurnNotSubmittedError)) throw error;
        if (!(await this.#repository.setQueueExecution(selected, null))) {
          throw new TaskQueueBlockedError();
        }
        this.#publishChanged(runtime);
        // “立即发送”没有绑定旧回合，允许在任务锁内刷新一次并重新选择 start/steer。
        // 显式回合引导不能跨回合投递；再次被拒绝仍恢复队列，不进行无限重试。
        if (expectedTurnId === undefined && retryRejectedSteer) {
          return this.#startUnlocked(runtime, selected.id, allowSteer, undefined, false);
        }
        throw error;
      }
      turn = running;
    } else {
      try {
        if (this.#startTurn) turn = await this.#startTurn(runtime, providerInput);
        else if (startConfiguredTurn)
          turn = await startConfiguredTurn(runtime.taskId, providerInput);
        else if (settings)
          turn = await runtime.provider.startTurn(runtime.taskId, providerInput, settings);
        else throw new Error("Missing queue execution configuration");
      } catch (error) {
        if (error instanceof AgentTurnNotSubmittedError) {
          if (!(await this.#repository.setQueueExecution(selected, null)))
            throw new TaskQueueBlockedError();
          this.#publishChanged(runtime);
        }
        throw error;
      }
    }
    this.#startResults.set(selected.id, turn);
    return this.#finishStart(runtime, selected, turn);
  }

  async #finishStart(
    runtime: QueueRuntime,
    selected: AgentQueueRecord,
    turn: AgentTurn,
  ): Promise<AgentTurn> {
    // 先保存启动结果和转移附件，再删除记录；任一步失败都可恢复，且不会再次调用 Provider。
    if (!(await this.#repository.setQueueExecution(selected, { state: "started", turn }))) {
      throw new TaskQueueItemNotFoundError();
    }
    this.#startResults.delete(selected.id);
    await this.#attachmentStore.startQueue(runtime.projectId, selected.id, turn.id);
    await this.#repository.deleteQueue(runtime.projectId, runtime.taskId, selected.id);
    this.#publishChanged(runtime);
    return turn;
  }

  /** 附件导出与队列变更共用任务锁，避免导出路径在回收后重新出现。 */
  async withTaskLock<T>(runtime: QueueTask, action: () => Promise<T>): Promise<T> {
    const key = `${runtime.projectId}\u0000${runtime.taskId}`;
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#locks.set(key, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }

  #withAttachmentReconciliation<T>(task: QueueTask, action: () => Promise<T>): Promise<T> {
    return this.withTaskLock(task, async () => {
      try {
        return await action();
      } finally {
        await this.#reconcileAttachments?.(task);
      }
    });
  }
}
