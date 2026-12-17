import { readFile } from "node:fs/promises";
import type { AcpQueueRepository } from "./native-queue.js";
import { TaskAttachmentNotFoundError } from "@codexly/core/task-attachments";
import { join } from "node:path";
import type { AgentProvider, AgentProviderTurnInput, AgentProviderEvent } from "@codexly/core";
import { PersistentTaskQueue, type QueueRuntime } from "@codexly/core/persistent-task-queue";
import { FileTaskQueueRepository } from "@codexly/core/file-task-queue";
import { AcpQueueAttachments } from "./queue-attachments.js";
import type {
  AgentTurn,
  AgentImageMediaType,
  AgentQueuedSubmissionStatus,
} from "@codexly/protocol";

const legacyId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

/** 调度与不确定结果恢复完全复用 Core；这里只适配 ACP 执行和授权附件引用。 */
export class AcpQueue {
  readonly #queue: PersistentTaskQueue;
  readonly #repository: AcpQueueRepository;
  readonly attachments: AcpQueueAttachments;
  constructor(
    directory: string,
    execute: (project: string, task: string, input: AgentProviderTurnInput) => Promise<AgentTurn>,
    emit: (event: AgentProviderEvent, project: string) => void,
    repository: AcpQueueRepository = new FileTaskQueueRepository(join(directory, "queues")),
  ) {
    this.attachments = new AcpQueueAttachments(directory, repository.allocateBatch);
    this.#repository = repository;
    this.#queue = new PersistentTaskQueue({
      repository: this.#repository,
      startTurn: (runtime, input) => execute(runtime.projectId, runtime.taskId, input),
      reconcileAttachments: async ({ projectId, taskId }) => {
        try {
          if (repository.reconcileBatches) {
            await repository.reconcileBatches(projectId, taskId);
            return;
          }
          await this.attachments.reconcile(taskId, () =>
            this.#repository.listQueue(projectId, taskId),
          );
        } catch {
          // 已提交的队列变更仍返回原结果，后续操作会重新核对磁盘并重试回收。
          process.stderr.write("ACP_QUEUE_ATTACHMENT_CLEANUP_FAILED\n");
        }
      },
      attachmentStore: {
        read: async (project, id, task) => {
          if (!task) throw new Error("Missing queue task");
          if (legacyId.test(id)) {
            const file = (await repository.legacyAttachments?.(project, task))?.get(id);
            // 只在展示时保留失效引用，允许用户移除或替换；实际投递仍须找到正文。
            return {
              attachment: file?.attachment ?? {
                id,
                kind: "file",
                name: "附件已失效，请重新添加",
                size: 0,
                mediaType: "application/octet-stream",
              },
            };
          }
          return { attachment: await this.attachments.metadata(task, id) };
        },
        retainQueue: () => Promise.resolve(),
        releaseQueue: () => Promise.resolve(),
        startQueue: () => Promise.resolve(),
      },
      resolveProviderInput: async (project, input, _provider, task) => {
        const images: AgentProviderTurnInput["images"][number][] = [],
          files: AgentProviderTurnInput["files"][number][] = [],
          textAttachments: AgentProviderTurnInput["textAttachments"][number][] = [];
        const directories: NonNullable<AgentProviderTurnInput["directories"]>[number][] = [];
        const legacy = input.attachments.some(({ id }) => legacyId.test(id))
          ? await repository.legacyAttachments?.(project, task)
          : undefined;
        for (const { id } of input.attachments) {
          const file = legacy?.get(id);
          if (!file && legacyId.test(id)) throw new TaskAttachmentNotFoundError();
          const meta = file?.attachment ?? (await this.attachments.metadata(task, id));
          if (file && meta.kind === "text") {
            textAttachments.push({ name: meta.name, text: await readFile(file.path, "utf8") });
            continue;
          }
          if (meta.kind === "directory" || meta.kind === "text") {
            const data = await this.attachments.read(task, id);
            if (!data) throw new Error("Missing queue attachment");
            const value = Buffer.from(data.content).toString("utf8");
            if (meta.kind === "directory") directories.push({ name: meta.name, path: value });
            else textAttachments.push({ name: meta.name, text: value });
          } else {
            const exported = file ?? (await this.attachments.export(task, id));
            if (meta.kind === "image")
              images.push({
                path: exported.path,
                mediaType: meta.mediaType as AgentImageMediaType,
                detail: "auto",
              });
            else files.push({ path: exported.path, name: meta.name, mediaType: meta.mediaType });
          }
        }
        return {
          attachmentIds: input.attachments.map((a) => a.id),
          providerInput: {
            text: input.text,
            skills: input.skills,
            images,
            files,
            textAttachments,
            ...(directories.length ? { directories } : {}),
          },
        };
      },
    });
    this.#emit = emit;
  }
  readonly #emit: (event: AgentProviderEvent, project: string) => void;
  async #runtime(provider: AgentProvider, project: string, task: string): Promise<QueueRuntime> {
    const metadata = await provider.readTaskMetadata?.(task);
    const engine = metadata?.engine;
    if (!engine) throw new Error("Queue task engine not found");
    return {
      provider,
      projectId: project,
      taskId: task,
      eventStream: {
        publish: (event) => {
          this.#emit({ ...event, provider: engine }, project);
        },
      },
    };
  }
  async add(
    provider: AgentProvider,
    project: string,
    task: string,
    input: AgentProviderTurnInput,
    clientMessage: string,
  ) {
    const runtime = await this.#runtime(provider, project, task);
    if (input.skills.length) throw new Error("ACP queue does not support legacy skills");
    return this.#queue.add(
      runtime,
      async () => ({
        type: "prompt" as const,
        text: input.text,
        skills: [],
        attachments: await this.attachments.prepare(project, task, input),
      }),
      clientMessage,
    );
  }
  async list(provider: AgentProvider, project: string, task: string) {
    const runtime = await this.#runtime(provider, project, task);
    return this.#queue.withTaskLock(runtime, () => this.#queue.list(runtime));
  }
  async exportAttachment(projectId: string, taskId: string, id: string, maxBytes?: number) {
    if (legacyId.test(id)) {
      return this.#queue.withTaskLock({ projectId, taskId }, async () => {
        const file = (await this.#repository.legacyAttachments?.(projectId, taskId))?.get(id);
        if (!file || (maxBytes !== undefined && file.attachment.size > maxBytes))
          throw new TaskAttachmentNotFoundError();
        return file;
      });
    }
    if (!id.startsWith("queue-")) return this.attachments.export(taskId, id, maxBytes);
    return this.#queue.withTaskLock({ projectId, taskId }, async () => {
      const records = await this.#repository.listQueue(projectId, taskId);
      if (!records.some((record) => record.input.attachments.some((item) => item.id === id)))
        throw new TaskAttachmentNotFoundError();
      return this.attachments.export(taskId, id, maxBytes);
    });
  }
  async start(
    provider: AgentProvider,
    project: string,
    task: string,
    id?: string,
    turnId?: string,
  ) {
    const runtime = await this.#runtime(provider, project, task);
    return this.#queue.start(runtime, id, turnId);
  }
  async resume(provider: AgentProvider, project: string, task: string) {
    return this.#queue.startNext(await this.#runtime(provider, project, task));
  }
  async delete(provider: AgentProvider, project: string, task: string, id: string) {
    return this.#queue.delete(await this.#runtime(provider, project, task), id);
  }
  async move(provider: AgentProvider, project: string, task: string, id: string, offset: -1 | 1) {
    return this.#queue.move(await this.#runtime(provider, project, task), id, offset);
  }
  async reorder(provider: AgentProvider, project: string, task: string, ids: readonly string[]) {
    return this.#queue.reorder(await this.#runtime(provider, project, task), ids);
  }
  async update(
    provider: AgentProvider,
    project: string,
    task: string,
    id: string,
    input: AgentProviderTurnInput,
    status: AgentQueuedSubmissionStatus,
    retained: unknown = [],
  ) {
    const runtime = await this.#runtime(provider, project, task);
    if (input.skills.length) throw new Error("ACP queue does not support legacy skills");
    return this.#queue.update(
      runtime,
      id,
      async (current) => {
        // 在任务锁内重新核对原条目，避免并发编辑把已经移除或其他条目的引用带回来。
        if (!Array.isArray(retained) || new Set(retained).size !== retained.length)
          throw new TaskAttachmentNotFoundError();
        const owned = new Set(current?.input.attachments.map((item) => item.id));
        const references = retained.map((reference: unknown) => {
          if (typeof reference !== "string" || !owned.has(reference))
            throw new TaskAttachmentNotFoundError();
          return { id: reference };
        });
        return {
          type: "prompt" as const,
          text: input.text,
          skills: [],
          attachments: [...references, ...(await this.attachments.prepare(project, task, input))],
        };
      },
      status,
    );
  }
}
