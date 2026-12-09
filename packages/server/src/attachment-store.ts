import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";

import {
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGE_TOTAL_BYTES,
  type AgentAttachment,
  type AgentAttachmentMediaType,
  type AgentImageMediaType,
} from "@codexly/protocol";
import { maximumBytesFor, validateUploadMetadata } from "./attachment-upload-metadata.js";
import { ownedAttachmentDirectory } from "./attachment-owned-cache.js";
import { AttachmentQueueIndex } from "./attachment-queue-index.js";
import {
  readAttachmentHeader as readHeader,
  openAttachmentStream,
} from "./attachment-file-reader.js";
import type {
  AttachmentStoreOptions,
  AttachmentUploadInput,
  ResolvedAttachment,
  StoredAttachmentContent,
  StoredAttachmentStream,
  StoredAttachmentUpload,
} from "./attachment-store-types.js";

export type {
  AttachmentStoreOptions,
  AttachmentUploadInput,
  ResolvedAttachment,
  StoredAttachmentContent,
  StoredAttachmentUpload,
} from "./attachment-store-types.js";

const DEFAULT_ATTACHMENT_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 1_500;
const DEFAULT_MAX_TOTAL_BYTES = MAX_AGENT_IMAGE_TOTAL_BYTES + MAX_AGENT_FILE_TOTAL_BYTES;

export class AttachmentNotFoundError extends Error {
  public constructor() {
    super("Attachment was not found or has expired");
    this.name = "AttachmentNotFoundError";
  }
}

interface StoredAttachment {
  attachment: AgentAttachment;
  consumedTurnId?: string;
  expiresAt: number;
  path: string;
  projectId: string;
}

async function isAnimatedGif(path: string): Promise<boolean> {
  const handle = await open(path, "r");
  let position = 13;
  let frames = 0;
  const readAt = async (length: number): Promise<Buffer | undefined> => {
    const value = Buffer.alloc(length);
    const { bytesRead } = await handle.read(value, 0, length, position);
    if (bytesRead !== length) {
      return undefined;
    }
    position += length;
    return value;
  };
  const skipBlocks = async (): Promise<boolean> => {
    for (;;) {
      const length = (await readAt(1))?.[0];
      if (length === undefined) {
        return false;
      }
      if (length === 0) {
        return true;
      }
      if ((await readAt(length)) === undefined) {
        return false;
      }
    }
  };

  try {
    const header = await readHeader(path, 13);
    const packed = header[10];
    if (header.length < 13 || packed === undefined) {
      return false;
    }
    if ((packed & 0x80) !== 0) {
      position += 3 * 2 ** ((packed & 0x07) + 1);
    }
    for (;;) {
      const marker = (await readAt(1))?.[0];
      if (marker === undefined || marker === 0x3b) {
        return frames > 1;
      }
      if (marker === 0x21) {
        if ((await readAt(1)) === undefined || !(await skipBlocks())) {
          return false;
        }
        continue;
      }
      if (marker !== 0x2c) {
        return false;
      }
      frames += 1;
      if (frames > 1) {
        return true;
      }
      const descriptor = await readAt(9);
      if (descriptor === undefined) {
        return false;
      }
      const imagePacked = descriptor[8] ?? 0;
      if ((imagePacked & 0x80) !== 0) {
        position += 3 * 2 ** ((imagePacked & 0x07) + 1);
      }
      if ((await readAt(1)) === undefined || !(await skipBlocks())) {
        return false;
      }
    }
  } finally {
    await handle.close();
  }
}

async function validateImage(path: string, mediaType: AgentAttachmentMediaType): Promise<void> {
  const value = await readHeader(path, 12);
  const valid =
    (mediaType === "image/png" &&
      value.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) ||
    (mediaType === "image/jpeg" && value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff) ||
    (mediaType === "image/webp" &&
      value.subarray(0, 4).toString("ascii") === "RIFF" &&
      value.subarray(8, 12).toString("ascii") === "WEBP") ||
    (mediaType === "image/gif" && /^GIF8[79]a$/u.test(value.subarray(0, 6).toString("ascii")));
  if (!valid || (mediaType === "image/gif" && (await isAnimatedGif(path)))) {
    throw new TypeError("Attachment image content is invalid or animated");
  }
}

async function validateText(path: string): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of createReadStream(path)) {
    decoder.decode(chunk as Buffer, { stream: true });
  }
  decoder.decode();
}

async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

export class AttachmentStore {
  readonly #attachmentDirectory: string;
  readonly #clock: () => number;
  readonly #createId: () => string;
  readonly #entries = new Map<string, StoredAttachment>();
  readonly #queueIndex = new AttachmentQueueIndex();
  readonly #maxBytes: number | undefined;
  readonly #maxEntries: number;
  readonly #maxTotalBytes: number;
  readonly #ttlMs: number;
  #pendingEntries = 0;
  #totalBytes = 0;

  public constructor(options: AttachmentStoreOptions = {}) {
    this.#attachmentDirectory =
      options.attachmentDirectory ?? join(tmpdir(), `codexly-attachments-${randomUUID()}`);
    this.#clock = options.clock ?? Date.now;
    this.#createId = options.createId ?? randomUUID;
    this.#maxBytes = options.maxBytes;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.#ttlMs = options.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS;
  }

  public add(projectId: string, input: AttachmentUploadInput): Promise<StoredAttachmentUpload> {
    return this.#add(projectId, input, this.#attachmentDirectory);
  }

  public addOwned(
    projectId: string,
    input: AttachmentUploadInput,
    owner: string,
  ): Promise<StoredAttachmentUpload> {
    return this.#add(
      projectId,
      input,
      ownedAttachmentDirectory(this.#attachmentDirectory, projectId, owner),
    );
  }

  /** 完成意图固定结果后才回收归属目录；重启后无需依赖内存附件索引。 */
  public async discardOwned(projectId: string, owner: string): Promise<void> {
    const directory = ownedAttachmentDirectory(this.#attachmentDirectory, projectId, owner);
    await rm(directory, { recursive: true, force: true });
    for (const [id, entry] of this.#entries) {
      if (entry.projectId === projectId && dirname(entry.path) === directory) {
        this.#entries.delete(id);
        this.#queueIndex.deleteAttachment(id);
        this.#totalBytes -= entry.attachment.size;
      }
    }
  }

  async #add(
    projectId: string,
    input: AttachmentUploadInput,
    directory: string,
  ): Promise<StoredAttachmentUpload> {
    await this.#pruneExpired();
    const extension = validateUploadMetadata(input);
    const maximumBytes = this.#maxBytes ?? maximumBytesFor(input.kind);
    if (this.#entries.size + this.#pendingEntries >= this.#maxEntries) {
      throw new RangeError("Attachment store capacity exceeded");
    }
    // 在首次异步文件操作前预留条目，阻止并发上传使用同一个剩余名额。
    this.#pendingEntries += 1;

    let filePath: string | undefined;
    try {
      const id = this.#createId();
      filePath = join(directory, `${Buffer.from(id).toString("base64url")}${extension}`);
      const digest = createHash("sha256");
      let bytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += value.byteLength;
          if (bytes > maximumBytes) {
            callback(new RangeError("Attachment exceeds the maximum size"));
            return;
          }
          digest.update(value);
          callback(null, value);
        },
      });

      await mkdir(directory, { recursive: true });
      await pipeline(input.content, limiter, createWriteStream(filePath, { flags: "wx" }));
      if (bytes === 0) {
        throw new RangeError("Attachment must not be empty");
      }
      if (input.kind === "image") {
        await validateImage(filePath, input.mediaType);
      } else if (input.kind === "text") {
        await validateText(filePath);
      }

      const attachment = {
        id,
        kind: input.kind,
        mediaType: input.mediaType,
        name: input.name,
        size: bytes,
      } satisfies AgentAttachment;
      if (this.#totalBytes + bytes > this.#maxTotalBytes) {
        throw new RangeError("Attachment store capacity exceeded");
      }
      // 总字节检查与提交不让出事件循环，保证并发上传只能基于最新容量提交。
      this.#entries.set(id, {
        attachment,
        // 计划副本由完成意图驱动回收；未知结果不能按普通上传 TTL 提前删掉。
        expiresAt: directory === this.#attachmentDirectory ? this.#clock() + this.#ttlMs : Infinity,
        path: filePath,
        projectId,
      });
      this.#totalBytes += bytes;
      return { attachment, contentDigest: digest.digest("hex") };
    } catch (error) {
      if (filePath !== undefined) {
        await removeFile(filePath);
      }
      throw error;
    } finally {
      this.#pendingEntries -= 1;
    }
  }

  public async resolve(
    projectId: string,
    ids: readonly string[],
  ): Promise<readonly ResolvedAttachment[]> {
    await this.#pruneExpired();
    const entries = ids.map((id) => {
      const entry = this.#entries.get(id);
      if (entry?.projectId !== projectId || entry.consumedTurnId !== undefined) {
        throw new AttachmentNotFoundError();
      }
      return entry;
    });
    const resolved: ResolvedAttachment[] = [];
    for (const entry of entries) {
      const { attachment, path } = entry;
      if (attachment.kind === "directory") {
        resolved.push({
          kind: "directory",
          name: attachment.name,
          path: await readFile(path, "utf8"),
          size: attachment.size,
        });
      } else if (attachment.kind === "file") {
        resolved.push({
          kind: "file",
          mediaType: attachment.mediaType,
          name: attachment.name,
          path,
          size: attachment.size,
        });
      } else if (attachment.kind === "image") {
        const mediaType = attachment.mediaType as AgentImageMediaType;
        // Codex 原生读取本地图片，避免在 Node.js 中制造 Base64 副本和 JSON 膨胀。
        resolved.push({
          kind: "image",
          mediaType,
          path,
          size: attachment.size,
        });
      } else {
        const content = await readFile(path);
        resolved.push({
          kind: "text",
          mediaType: "text/plain",
          name: attachment.name,
          size: attachment.size,
          text: new TextDecoder("utf-8", { fatal: true }).decode(content),
        });
      }
    }
    return resolved;
  }

  public async read(projectId: string, id: string): Promise<StoredAttachmentContent> {
    await this.#pruneExpired();
    const entry = this.#entries.get(id);
    if (entry?.projectId !== projectId || entry.consumedTurnId !== undefined) {
      throw new AttachmentNotFoundError();
    }
    // 预览只通过随机附件 ID 读取已导入副本，不向浏览器暴露宿主文件路径。
    return { attachment: entry.attachment, content: await readFile(entry.path) };
  }

  public async stream(projectId: string, id: string): Promise<StoredAttachmentStream> {
    await this.#pruneExpired();
    const entry = this.#entries.get(id);
    if (entry?.projectId !== projectId || entry.consumedTurnId !== undefined) {
      throw new AttachmentNotFoundError();
    }
    return { attachment: entry.attachment, content: await openAttachmentStream(entry.path) };
  }

  public async readSubmitted(projectId: string, id: string): Promise<StoredAttachmentContent> {
    await this.#pruneExpired();
    const entry = this.#entries.get(id);
    if (entry?.projectId !== projectId || entry.consumedTurnId === undefined) {
      throw new AttachmentNotFoundError();
    }
    // 任务时间线只读取已提交副本，待提交预览与运行中消息保持清晰边界。
    return { attachment: entry.attachment, content: await readFile(entry.path) };
  }

  public async consume(projectId: string, ids: readonly string[], turnId?: string): Promise<void> {
    for (const id of new Set(ids)) {
      const entry = this.#entries.get(id);
      if (entry?.projectId !== projectId) {
        continue;
      }
      if (turnId !== undefined) {
        // 运行中附件保留到 Turn 结束，供 Provider 文件引用和乐观消息预览共同读取。
        entry.consumedTurnId = turnId;
        entry.expiresAt = this.#clock() + this.#ttlMs;
      } else {
        await this.#delete(id);
      }
    }
  }

  public async retainQueue(
    projectId: string,
    ids: readonly string[],
    queuedSubmissionId: string,
    replaceExisting = false,
  ): Promise<void> {
    const uniqueIds = [...new Set(ids)];
    for (const id of uniqueIds) {
      const entry = this.#entries.get(id);
      if (entry?.projectId !== projectId || entry.consumedTurnId !== undefined) {
        throw new AttachmentNotFoundError();
      }
      entry.expiresAt = this.#clock() + this.#ttlMs;
    }
    if (!replaceExisting) {
      this.#queueIndex.retain(projectId, queuedSubmissionId, uniqueIds);
      return;
    }
    const removed = this.#queueIndex.replace(projectId, queuedSubmissionId, uniqueIds);
    await Promise.all(removed.map((attachmentId) => this.#delete(attachmentId)));
  }

  public startQueue(projectId: string, queuedSubmissionId: string, turnId: string): Promise<void> {
    for (const attachmentId of this.#queueIndex.take(projectId, queuedSubmissionId)) {
      const entry = this.#entries.get(attachmentId);
      if (entry?.projectId === projectId) {
        entry.consumedTurnId = turnId;
        entry.expiresAt = this.#clock() + this.#ttlMs;
      }
    }
    return Promise.resolve();
  }

  public async releaseQueue(projectId: string, queuedSubmissionId: string): Promise<void> {
    const attachmentIds = this.#queueIndex.take(projectId, queuedSubmissionId);
    await Promise.all(
      attachmentIds.map(async (attachmentId) => {
        const entry = this.#entries.get(attachmentId);
        // 立即引导会先把附件交给当前 Turn，再删除原队列项；已提交附件由 Turn 生命周期释放。
        if (entry?.projectId === projectId && entry.consumedTurnId === undefined) {
          await this.#delete(attachmentId);
        }
      }),
    );
  }

  public async discard(id: string): Promise<void> {
    await this.#delete(id);
  }

  public async releaseTurn(projectId: string, turnId: string): Promise<void> {
    for (const [id, entry] of this.#entries) {
      if (entry.projectId === projectId && entry.consumedTurnId === turnId) {
        await this.#delete(id);
      }
    }
  }

  public async releaseProject(projectId: string): Promise<void> {
    this.#queueIndex.clearProject(projectId);
    const attachmentIds = [...this.#entries]
      .filter(([, entry]) => entry.projectId === projectId)
      .map(([attachmentId]) => attachmentId);
    await Promise.all(attachmentIds.map((attachmentId) => this.#delete(attachmentId)));
  }

  public async releaseProjectRuntime(projectId: string): Promise<void> {
    const attachmentIds = [...this.#entries]
      .filter(
        ([attachmentId, entry]) =>
          entry.projectId === projectId && !this.#queueIndex.hasAttachment(attachmentId),
      )
      .map(([attachmentId]) => attachmentId);
    await Promise.all(attachmentIds.map((attachmentId) => this.#delete(attachmentId)));
  }

  public async clear(): Promise<void> {
    await Promise.all([...this.#entries.keys()].map((id) => this.#delete(id)));
  }

  public async dispose(): Promise<void> {
    await this.clear();
    await rm(this.#attachmentDirectory, { force: true, recursive: true });
  }

  async #delete(id: string): Promise<void> {
    const entry = this.#entries.get(id);
    if (entry === undefined) {
      return;
    }
    this.#entries.delete(id);
    this.#queueIndex.deleteAttachment(id);
    this.#totalBytes -= entry.attachment.size;
    await removeFile(entry.path);
  }

  async #pruneExpired(): Promise<void> {
    const now = this.#clock();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt <= now && !this.#queueIndex.hasAttachment(id)) {
        await this.#delete(id);
      }
    }
  }
}
