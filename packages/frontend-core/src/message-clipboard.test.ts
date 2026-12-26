import {
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_TEXT_BYTES,
} from "@codexly/protocol";
import { afterEach, expect, it, vi } from "vitest";
import {
  decodeMessageClipboard,
  encodeMessageClipboard,
  readCopiedAttachments,
} from "./message-clipboard.js";

const file = { id: "ok", kind: "file", mediaType: "text/plain", name: "a.txt", size: 2 } as const;
const source = { projectId: "project", taskId: "task", text: "原文" };
const url = (_project: string, _task: string, id: string) => id;

afterEach(() => vi.unstubAllGlobals());

it("目录不会复制本地路径或阻断同一消息的正文和普通附件", async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response("ok")));
  vi.stubGlobal("fetch", fetch);
  const message = decodeMessageClipboard(
    encodeMessageClipboard({
      ...source,
      attachments: [{ ...file, id: "dir", kind: "directory" }, file],
    }),
  );
  expect(message?.text).toBe("原文");
  if (!message) throw new Error("消息未识别");
  const signal = new AbortController().signal;
  const files = await readCopiedAttachments(message, url, signal);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("ok", { signal });
  expect(files.map(({ file }) => file.name)).toEqual(["a.txt"]);
});

it("小文件并行读取，保留原顺序并跳过失效或长度不符的附件", async () => {
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (id: string) => {
    if (id === "slow") return first.promise;
    if (id === "gone") return new Response(null, { status: 404 });
    return new Response(id);
  });
  vi.stubGlobal("fetch", fetch);
  const attachments = ["slow", "gone", "wrong", "ok"].map((id) => ({ ...file, id }));
  const pending = readCopiedAttachments(
    { ...source, attachments },
    url,
    new AbortController().signal,
  );
  expect(fetch.mock.calls.length).toBeGreaterThan(1);
  first.resolve(new Response("ab"));
  const files = await pending;
  expect(await Promise.all(files.map(({ file }) => file.text()))).toEqual(["ab", "ok"]);
});

it("超过内联额度的历史文本作为文件完整恢复，跳过超过单文件上限的条目", async () => {
  const text = "a".repeat(MAX_AGENT_TEXT_BYTES + 1);
  const fetch = vi.fn(() => Promise.resolve(new Response(text)));
  vi.stubGlobal("fetch", fetch);
  const attachments = [
    { ...file, id: "oversized", size: MAX_AGENT_FILE_BYTES + 1 },
    { ...file, kind: "text" as const, size: text.length },
  ];
  const files = await readCopiedAttachments(
    { ...source, attachments },
    url,
    new AbortController().signal,
  );
  expect(fetch).toHaveBeenCalledOnce();
  expect(files.map(({ kind }) => kind)).toEqual(["file"]);
  expect(await files[0]?.file.text()).toBe(text);
});

it("按草稿中的图片张数和剩余字节预检，只下载还能放下的条目", async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response("ok")));
  vi.stubGlobal("fetch", fetch);
  const image = { ...file, id: "image", kind: "image" as const };
  const attachments = [image, { ...file, id: "full", size: 3 }, file];
  const signal = new AbortController().signal;
  const files = await readCopiedAttachments({ ...source, attachments }, url, signal, [
    ...Array.from({ length: MAX_AGENT_IMAGES }, () => image),
    { kind: "file", size: MAX_AGENT_FILE_TOTAL_BYTES - 2 },
  ]);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("ok", { signal });
  expect(files).toHaveLength(1);
});

it("大文件独占读取，声明大小不符时直接取消响应体", async () => {
  const response = new Response("ok", { headers: { "Content-Length": "2" } });
  const first = Promise.withResolvers<Response>();
  const fetch = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  const attachments = [{ ...file, size: MAX_AGENT_TEXT_BYTES + 1 }, file];
  const pending = readCopiedAttachments(
    { ...source, attachments },
    url,
    new AbortController().signal,
  );
  expect(fetch).toHaveBeenCalledOnce();
  first.resolve(response);
  await expect(pending).resolves.toEqual([]);
  expect(response.bodyUsed).toBe(true);
});
