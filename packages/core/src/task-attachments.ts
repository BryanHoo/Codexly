import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { renameStorageFile, copyTaskStorage } from "./task-storage-files.js";
import { join } from "node:path";
import type { AgentProviderTurnInput } from "./agent-provider.js";
import type { AgentMessageAttachment } from "@codexly/protocol";
import {
  PersistentHistoricalAttachmentStore,
  type HistoricalAttachmentMetadata,
} from "./persistent-historical-attachment-store.js";

/** 与 Codex 共用正文仓储；每个引用独立落盘，读取旧附件不需要扫描分页历史。 */
export class HistoricalTaskAttachments {
  readonly store: PersistentHistoricalAttachmentStore;
  constructor(readonly directory: string) {
    this.store = new PersistentHistoricalAttachmentStore(join(directory, "blobs"));
  }
  #directory(taskId: string) {
    return join(this.directory, "references", createHash("sha256").update(taskId).digest("hex"));
  }
  #path(taskId: string, id: string) {
    return join(this.#directory(taskId), createHash("sha256").update(id).digest("hex"));
  }
  async prepare(taskId: string, input: AgentProviderTurnInput): Promise<AgentMessageAttachment[]> {
    const attachments: AgentMessageAttachment[] = [];
    const add = (attachment: AgentMessageAttachment | undefined, sourceTaskId?: string) => {
      // 发送成功必须意味着历史可恢复；正文持久化失败时不能静默丢弃卡片再启动 SDK。
      if (!attachment) throw new Error("任务 附件保存失败，请检查附件与存储后重试");
      // 来源链接随新任务的消息保存，附件内容仍由原有授权入口读取。
      attachments.push(
        sourceTaskId ? { ...attachment, continuationSourceTaskId: sourceTaskId } : attachment,
      );
    };
    for (const [index, image] of input.images.entries())
      add(await this.store.addLocalImage(taskId, image.path, index));
    for (const [index, text] of input.textAttachments.entries())
      add(await this.store.addText(taskId, text, index), text.continuationSourceTaskId);
    for (const directory of input.directories ?? [])
      add(await this.store.addDirectory(taskId, directory));
    for (const file of input.files)
      add(await this.store.addLocalFile(taskId, file), file.continuationSourceTaskId);
    await this.#persistReferences(taskId);
    return attachments;
  }
  /** 正文和引用都落盘后才交给实时事件及历史快照。 */
  async addBase64(
    taskId: string,
    input: Readonly<{ encoded: string; name: string; mediaType: string; image: boolean }>,
  ): Promise<AgentMessageAttachment | undefined> {
    const image = input.image ? await this.store.addBase64Image(taskId, input, 0) : undefined;
    const attachment = image ?? (await this.store.addBase64File(taskId, input));
    if (attachment) await this.#persistReferences(taskId);
    return attachment;
  }
  async #persistReferences(taskId: string): Promise<void> {
    const pending = this.store.pendingMetadata(taskId);
    if (!pending.length) return;
    await mkdir(this.#directory(taskId), { recursive: true, mode: 0o700 });
    for (const metadata of pending) {
      const path = this.#path(taskId, metadata.attachment.id);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(metadata), { mode: 0o600 });
        await renameStorageFile(temporary, path);
        this.store.markPersisted(taskId, metadata.attachment.id);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
  async read(taskId: string, id: string, maxBytes?: number) {
    let metadata: Omit<HistoricalAttachmentMetadata, "schemaVersion"> & { schemaVersion: unknown };
    try {
      metadata = JSON.parse(
        await readFile(this.#path(taskId, id), "utf8"),
      ) as HistoricalAttachmentMetadata;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
    if (metadata.schemaVersion !== 1 || metadata.attachment.id !== id) return undefined;
    // 按任务引用的元数据限制预览，避免 Worker 为超限正文分配缓冲区。
    if (maxBytes !== undefined && metadata.attachment.size > maxBytes) return undefined;
    await this.store.restoreAttachment(taskId, { ...metadata, schemaVersion: 1 });
    return this.store.read(taskId, id);
  }
  /** 队列列表只取小型元数据，不读取图片或文件正文。 */
  async metadata(taskId: string, id: string): Promise<AgentMessageAttachment> {
    const metadata = JSON.parse(await readFile(this.#path(taskId, id), "utf8")) as Omit<
      HistoricalAttachmentMetadata,
      "schemaVersion"
    > & { schemaVersion: unknown };
    if (metadata.schemaVersion !== 1 || metadata.attachment.id !== id)
      throw new Error("任务 附件引用无效");
    return metadata.attachment;
  }
  async deleteTask(taskId: string) {
    await this.store.removeTask(taskId);
    await rm(this.#directory(taskId), { recursive: true, force: true });
    await rm(join(this.directory, "exports", createHash("sha256").update(taskId).digest("hex")), {
      recursive: true,
      force: true,
    });
  }
  /** 只复制分叉点之前实际展示的附件；引用 ID 不变，正文及删除生命周期归新任务独立所有。 */
  async forkAttachment(
    source: string,
    target: string,
    id: string,
    destination = this,
  ): Promise<void> {
    const metadata = JSON.parse(await readFile(this.#path(source, id), "utf8")) as Omit<
      HistoricalAttachmentMetadata,
      "schemaVersion"
    > & { schemaVersion: unknown };
    if (
      metadata.schemaVersion !== 1 ||
      metadata.attachment.id !== id ||
      !/^[a-f0-9]{64}$/u.test(metadata.blobKey)
    )
      throw new Error("任务 分叉附件记录无效");
    const sourceHash = createHash("sha256").update(source).digest("hex");
    const targetHash = createHash("sha256").update(target).digest("hex");
    await mkdir(destination.#directory(target), { recursive: true, mode: 0o700 });
    await copyTaskStorage(
      join(this.directory, "blobs", sourceHash, metadata.blobKey),
      join(destination.directory, "blobs", targetHash, metadata.blobKey),
      true,
    );
    await writeFile(destination.#path(target, id), JSON.stringify(metadata), { mode: 0o600 });
  }
}

export { copyTaskStorage, renameStorageFile } from "./task-storage-files.js";

export { exportTaskAttachment, TaskAttachmentNotFoundError } from "./task-attachment-export.js";
