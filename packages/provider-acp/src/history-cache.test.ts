import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AcpHistory } from "./history.js";
import { AcpHistoryCache } from "./history-cache.js";
import { AcpHistoryUse } from "./history-use.js";
import type { AgentTurn } from "@codexly/protocol";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const turn: AgentTurn = {
  id: "turn",
  status: "completed",
  startedAt: null,
  completedAt: null,
  error: null,
  items: [{ id: "message", type: "message", role: "assistant", text: "正文".repeat(100) }],
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "acp-cache-"));
  roots.push(root);
  return { root, history: new AcpHistory(root), cache: new AcpHistoryCache(root, undefined, 900) };
}
it("按最近访问淘汰可重放正文，保留未知及不可重放历史和独有附件", async () => {
  const { root, history, cache } = await fixture();
  let time = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => time++);
  for (const task of ["old", "recent", "unknown", "resume-only"]) await history.append(task, turn);
  await cache.setReplayable("old", true);
  await cache.setReplayable("recent", true);
  await cache.setReplayable("resume-only", false);
  const attachments = join(root, "task-attachments");
  await mkdir(attachments);
  await writeFile(join(attachments, "original"), "唯一附件");
  await cache.prune();
  expect((await history.read("old")).turns).toEqual([]);
  expect((await history.read("recent")).turns).toHaveLength(1);
  expect((await history.read("unknown")).turns).toHaveLength(1);
  expect((await history.read("resume-only")).turns).toHaveLength(1);
  expect(await readFile(join(attachments, "original"), "utf8")).toBe("唯一附件");
});
it("跨实例占用保护活动历史，释放后将超大闲置缓存回收", async () => {
  const { root, history, cache } = await fixture();
  await history.append("task", turn);
  await cache.setReplayable("task", true);
  const release = await cache.acquire("task");
  const other = new AcpHistoryCache(root, undefined, 0);
  await other.prune();
  expect((await history.read("task")).turns).toHaveLength(1);
  await release();
  await other.prune();
  expect((await history.read("task")).turns).toEqual([]);
});

it("另一端能翻页和读取附件，但不能恢复会话或释放原租约", async () => {
  const { root, history, cache } = await fixture();
  const usage = new AcpHistoryUse(history);
  const release = await cache.acquire("task");
  try {
    await history.replace(
      "task",
      Array.from({ length: 25 }, (_, i) => ({ ...turn, id: String(i) })),
    );
    const [attachment] = await cache.content("task").prepare("task", {
      text: "",
      images: [],
      files: [],
      skills: [],
      textAttachments: [{ name: "续文.txt", text: "已提交的附件" }],
    });
    if (!attachment) throw new Error("未生成附件");
    expect(await usage.retain("task")).toBe(false);
    const page = await history.read("task");
    if (!page.cursor) throw new Error("缺少分页游标");
    expect((await history.read("task", page.cursor)).turns[0]?.id).toBe("0");
    const originals = new AcpHistoryCache(join(root, "originals")).content("task");
    const file = await usage.readAttachment(originals, "task", attachment.id);
    expect(file?.content.toString()).toBe("已提交的附件");
    await expect(usage.connect("task", vi.fn(), false)).rejects.toMatchObject({ code: "EBUSY" });
    await usage.close();
    await expect(history.cache.acquire("task")).rejects.toMatchObject({ code: "EBUSY" });
  } finally {
    await release();
  }
});

it("冷启动先保护并读取当前会话，超额回收优先处理闲置会话", async () => {
  const { root, history } = await fixture();
  const cache = new AcpHistoryCache(root, undefined, 0);
  for (const id of ["open", "idle"]) {
    await history.append(id, turn);
    await cache.setReplayable(id, true);
  }

  const release = await cache.acquire("open");
  try {
    expect((await history.read("open")).turns).toEqual([turn]);
    expect(await cache.wasEvicted("idle")).toBe(false);
    await cache.prune();
    expect(await history.hasTurns("open")).toBe(true);
    expect(await cache.wasEvicted("idle")).toBe(true);
  } finally {
    await release();
  }
  await cache.prune();
  expect(await cache.wasEvicted("open")).toBe(true);
});
it("兼容能力在重启后保留，能力撤回后不再淘汰", async () => {
  const { root, history, cache } = await fixture();
  await history.append("task", turn);
  await cache.setReplayable("task", true);
  await cache.setReplayable("task", false);
  await new AcpHistoryCache(root, undefined, 0).prune();
  expect((await history.read("task")).turns).toHaveLength(1);
});
it("淘汰使旧游标明确失效，不影响目录中的非历史文件", async () => {
  const { root, history, cache } = await fixture();
  await history.replace(
    "task",
    Array.from({ length: 25 }, (_, i) => ({ ...turn, id: String(i) })),
  );
  const page = await history.read("task");
  const directory = join(root, createHash("sha256").update("task").digest("hex"));
  await writeFile(join(directory, "keep.json"), "保留");
  await cache.setReplayable("task", true);
  await new AcpHistoryCache(root, undefined, 0).prune();
  if (!page.cursor) throw new Error("缺少分页游标");
  await expect(history.read("task", page.cursor)).rejects.toThrow("失效");
  expect(await readdir(directory)).toContain("keep.json");
});

it("同一运行时的搜索和视图共享保护，最后一个使用者释放后才可回收", async () => {
  const { root, history, cache } = await fixture();
  await history.append("task", turn);
  await cache.setReplayable("task", true);
  const view = await cache.acquire("task");
  const search = await cache.acquire("task");
  await view();
  const other = new AcpHistoryCache(root, undefined, 0);
  await other.prune();
  expect(await history.hasTurns("task")).toBe(true);
  await search();
  await other.prune();
  expect(await history.hasTurns("task")).toBe(false);
});

it("退订归还租约后立即返回，后台再回收超额历史", async () => {
  const { root } = await fixture();
  const history = new AcpHistory(root, undefined, 0);
  const usage = new AcpHistoryUse(history);
  try {
    for (const task of ["first", "second"]) {
      await usage.retain(task);
      await history.append(task, turn);
      await history.cache.setReplayable(task, true);
      await usage.release(task);
    }
    expect(await history.hasTurns("first")).toBe(true);
    expect(await history.hasTurns("second")).toBe(true);
    await vi.waitFor(
      async () => {
        expect(await history.hasTurns("first")).toBe(false);
        expect(await history.hasTurns("second")).toBe(false);
      },
      { timeout: 3_000 },
    );
  } finally {
    await history.cache.stopMaintenance();
  }
});

it("并发关闭多个任务后统一回收，不因维护锁忙而遗留超额缓存", async () => {
  const { root } = await fixture();
  const history = new AcpHistory(root, undefined, 0);
  const usage = new AcpHistoryUse(history);
  for (const task of ["a", "b", "c"]) {
    await usage.retain(task);
    await history.append(task, turn);
    await history.cache.setReplayable(task, true);
  }
  await usage.close();
  await history.cache.stopMaintenance();
  for (const task of ["a", "b", "c"]) expect(await history.hasTurns(task)).toBe(false);
});

it("回答续文和工具详情计入缓存预算，回收不删除用户上传的原始附件", async () => {
  const { root, history, cache } = await fixture();
  await history.append("task", { ...turn, items: [] });
  await cache.setReplayable("task", true);
  const [attachment] = await cache.content("task").prepare("task", {
    text: "",
    images: [],
    files: [],
    skills: [],
    textAttachments: [{ name: "回答续文", text: "超长回答".repeat(1000) }],
  });
  if (!attachment) throw new Error("未生成续文");
  const originals = join(root, "task-attachments");
  await mkdir(originals);
  await writeFile(join(originals, "user-file"), "用户文件");
  expect(await cache.content("task").read("task", attachment.id)).toBeDefined();
  await cache.prune();
  expect(await history.hasTurns("task")).toBe(false);
  expect(await cache.content("task").read("task", attachment.id)).toBeUndefined();
  expect(await readFile(join(originals, "user-file"), "utf8")).toBe("用户文件");
});
