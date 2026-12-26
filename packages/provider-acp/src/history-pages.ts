import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";

export class AcpHistoryCorruptionError extends Error {}
export const PAGE_BYTES = 4 * 1024 * 1024;
export const RECENT_TURNS = 20;

export async function* readHistoryPages(file: FileHandle, end: number, cursor?: string) {
  // 从提交位置向前补读。连续搜索复用页首剩余字节，长记录按倍数扩容，多读一个字节辨认恰好占满一页的记录边界。
  let start = end;
  let data: Buffer = Buffer.alloc(0);
  while (start || data.length) {
    let boundary = data.length - 1;
    for (let count = 0; boundary > 0 && count < RECENT_TURNS; count++)
      boundary = data.lastIndexOf(10, boundary - 1);
    if (boundary <= 0 && start && data.length <= PAGE_BYTES) {
      const length = Math.min(
        start,
        PAGE_BYTES + 1 - data.length,
        Math.max(64 * 1024, data.length + 1),
      );
      const next = Buffer.allocUnsafe(length + data.length);
      start -= length;
      let read = 0;
      while (read < length) {
        const result = await file.read(next, read, length - read, start + read);
        if (!result.bytesRead) throw new AcpHistoryCorruptionError("ACP 历史记录不完整");
        read += result.bytesRead;
      }
      data.copy(next, length);
      data = next;
      continue;
    }
    // 读满字节预算时，最前一段可能从 UTF-8 字符中间开始，留到下一页再解码。
    const offset =
      boundary >= 0 ? boundary + 1 : start || data.length > PAGE_BYTES ? data.indexOf(10) + 1 : 0;
    if (offset >= data.length || data.at(-1) !== 10) {
      if (cursor) throw new Error("ACP 历史游标不是记录边界");
      throw new AcpHistoryCorruptionError("ACP 历史记录不完整");
    }
    yield { data: data.subarray(offset), end: start + offset };
    data = data.subarray(0, offset);
  }
}

export async function* readHistoryLines(path: string, committed: number) {
  const stream = createReadStream(path, {
    end: committed - 1,
    highWaterMark: 64 * 1024,
  });
  // 一条长回合可跨多个读取块。仅在找到换行后拼接一次，避免反复复制和扫描已读前缀。
  const parts: Buffer[] = [];
  let carried = 0;
  try {
    for await (const chunk of stream) {
      const data = chunk as Buffer;
      let start = 0,
        end: number;
      while ((end = data.indexOf(10, start)) >= 0) {
        if (carried + end - start >= PAGE_BYTES)
          throw new AcpHistoryCorruptionError("ACP 单回合历史超过存储预算");
        const tail = data.subarray(start, end);
        const line = carried ? Buffer.concat([...parts, tail]) : tail;
        parts.length = 0;
        carried = 0;
        yield line;
        start = end + 1;
      }
      if (start < data.length) {
        parts.push(data.subarray(start));
        carried += data.length - start;
      }
      if (carried >= PAGE_BYTES) throw new AcpHistoryCorruptionError("ACP 单回合历史超过存储预算");
    }
    if (carried) throw new AcpHistoryCorruptionError("ACP 历史记录不完整");
  } finally {
    stream.destroy();
  }
}
