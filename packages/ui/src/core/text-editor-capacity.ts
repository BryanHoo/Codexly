import { deviceCacheBudget } from "@codexly/frontend-core/byte-lru";

const minimum = 64 * 1024;
const defaultBytes = 32 * 1024 * 1024;

export class TextEditorCapacity {
  private used = 0;
  private maxBytes: number;
  // 小内存设备只缩小可重建缓存，不能因此减少可打开的草稿。
  constructor(maxBytes = Math.max(defaultBytes, deviceCacheBudget(defaultBytes))) {
    this.maxBytes = maxBytes;
  }

  reserve() {
    // 读取前只占一个小文件的空间。正文按增量统计的 UTF-8 字节数加 25% 余量计费。
    // 已打开的文件可以继续增长，超预算只影响新读取，绝不因输入或保存失败丢弃草稿。
    if (this.used + minimum > this.maxBytes)
      throw Object.assign(new Error("Text editor draft capacity exhausted"), {
        code: "TEXT_EDITOR_CAPACITY",
      });
    let charged = minimum;
    this.used += charged;
    return {
      resize: (bytes: number) => {
        if (!charged) return;
        const next = Math.max(minimum, Math.ceil(bytes * 1.25));
        this.used += next - charged;
        charged = next;
      },
      release: () => {
        this.used -= charged;
        charged = 0;
      },
    };
  }
}

export type DraftReservation = ReturnType<TextEditorCapacity["reserve"]>;

// 同一页面的所有客户端共用预算，切换项目或主机不能绕过容量保护。
export const textEditorCapacity = new TextEditorCapacity();
