import type { FileHandle } from "node:fs/promises";

export class AcpHistoryCorruptionError extends Error {}
const PAGE_BYTES = 4 * 1024 * 1024;
export const RECENT_TURNS = 20;

export async function* readHistoryPages(file: FileHandle, end: number, cursor?: string) {
  // 从提交位置向前补读。连续搜索复用页首剩余字节，长记录按倍数扩容，最多保留一页。
  let start = end;
  let data: Buffer = Buffer.alloc(0);
  while (start || data.length) {
    let boundary = data.length - 1;
    for (let count = 0; boundary > 0 && count < RECENT_TURNS; count++)
      boundary = data.lastIndexOf(10, boundary - 1);
    if (boundary <= 0 && start && data.length < PAGE_BYTES) {
      const length = Math.min(start, PAGE_BYTES - data.length, Math.max(64 * 1024, data.length));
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
    const offset = boundary >= 0 ? boundary + 1 : start ? data.indexOf(10) + 1 : 0;
    if (offset >= data.length || data.at(-1) !== 10) {
      if (cursor) throw new Error("ACP 历史游标不是记录边界");
      throw new AcpHistoryCorruptionError("ACP 历史记录不完整");
    }
    yield { data: data.subarray(offset), end: start + offset };
    data = data.subarray(0, offset);
  }
}
