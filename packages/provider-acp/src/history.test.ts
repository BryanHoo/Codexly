import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import type { AgentTurn } from "@codexly/protocol";
import { AcpHistory } from "./history.js";
import { searchAcpHistory } from "./history-search.js";
import { readHistoryPages } from "./history-pages.js";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "acp-history-"));
  roots.push(root);
  return new AcpHistory(root);
}
function turn(i: number): AgentTurn {
  return {
    id: String(i),
    status: "completed",
    startedAt: null,
    completedAt: null,
    error: null,
    items: [
      { id: `message-${String(i)}`, type: "message", role: "assistant", text: `中文 ${String(i)}` },
    ],
  };
}
function* turns(count: number) {
  for (let i = 0; i < count; i++) yield turn(i);
}
describe("ACP 历史分页", () => {
  it("跨读取块和大页搜索保持回合顺序，命中游标能重新打开同一页", async () => {
    const h = await fixture();
    const rows = Array.from(turns(65));
    for (const i of [10, 11, 12]) rows[i] = { ...turn(i), error: "文".repeat(500_000) };
    await h.replace("task", rows);
    const ids: string[] = [];
    for await (const page of h.pages("task")) ids.unshift(...page.turns.map((turn) => turn.id));
    expect(ids).toEqual(rows.map((t) => t.id));
    const earliest = await searchAcpHistory(h, "task", { query: "中文 0" });
    expect(earliest.data.map((hit) => hit.turnId)).toEqual(["0"]);
    expect((await h.read("task", earliest.data[0]?.turnCursor)).turns[0]?.id).toBe("0");
  });
  it("连续翻页不会重复读取已经预读的字节", async () => {
    const h = await fixture();
    const path = join(h.directory, "history.jsonl");
    const body = (JSON.stringify(turn(1)) + "\n").repeat(2000);
    await writeFile(path, body);
    const file = await open(path, "r");
    try {
      const reads = vi.spyOn(file, "read");
      const size = Buffer.byteLength(body);
      let delivered = 0;
      for await (const page of readHistoryPages(file, size)) delivered += page.data.length;
      expect(delivered).toBe(size);
      let bytes = 0;
      for (const result of reads.mock.settledResults) {
        if (result.type === "fulfilled") bytes += result.value.bytesRead;
      }
      expect(bytes).toBe(size);
    } finally {
      await file.close();
    }
  });
  it("重启后按时间顺序读取最新20回合并遍历全部历史", async () => {
    const h = await fixture();
    await h.replace("task", turns(63));
    const reader = new AcpHistory(h.directory);
    let page = await reader.read("task");
    expect(page.turns.map((t) => t.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => String(i + 43)),
    );
    const ids = page.turns.map((t) => t.id);
    while (page.cursor) {
      page = await reader.read("task", page.cursor);
      ids.unshift(...page.turns.map((t) => t.id));
    }
    expect(ids).toEqual(Array.from({ length: 63 }, (_, i) => String(i)));
  });
  it("失败重放保留旧版本，且允许稍后重试", async () => {
    const h = await fixture();
    await h.replace("task", turns(1));
    function* broken() {
      yield turn(99);
      throw new Error("重放断线");
    }
    await expect(h.replace("task", broken())).rejects.toThrow("重放断线");
    expect((await h.read("task")).turns[0]?.id).toBe("0");
    await h.replace("task", turns(2));
    expect((await h.read("task")).turns).toHaveLength(2);
  });
  it("追加不改变既有分页版本，旧游标在重新重放后仍可读取", async () => {
    const h = await fixture();
    await h.replace("task", turns(25));
    const old = await h.read("task");
    await h.append("task", turn(25));
    expect((await h.read("task")).turns.at(-1)?.id).toBe("25");
    await h.replace("task", turns(1));
    expect((await h.read("task", old.cursor ?? undefined)).turns.map((t) => t.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
  });
  it("任务隔离，拒绝跨任务和无效字节游标", async () => {
    const h = await fixture();
    await h.replace("a", turns(21));
    const p = await h.read("a");
    await expect(h.read("b", p.cursor ?? undefined)).rejects.toThrow("游标");
    await expect(h.read("a", "../../secret")).rejects.toThrow("游标");
    expect(await h.read("missing")).toEqual({ turns: [], cursor: null });
  });
  it("同任务跨实例写入冲突显式失败，不覆盖在途重放", async () => {
    const h = await fixture();
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    async function* pending() {
      started.resolve(undefined);
      await gate.promise;
      yield turn(0);
    }
    const write = h.replace("task", pending());
    await started.promise;
    await expect(new AcpHistory(h.directory).replace("task", turns(1))).rejects.toThrow("写入");
    gate.resolve(undefined);
    await write;
  });
  it("完整一页大小的回合可在正向、倒序和游标读取时独立返回", async () => {
    const h = await fixture();
    const large = { ...turn(1), error: "" };
    large.error = "a".repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(large)) - 1);
    await h.replace("task", [turn(0)]);
    await h.append("task", large);
    await h.append("task", turn(2));
    const ids = [];
    for await (const entry of h.entries("task")) ids.push(entry.turn.id);
    expect(ids).toEqual(["0", "1", "2"]);
    const latest = await h.read("task");
    expect(latest.turns).toEqual([turn(2)]);
    const middle = await h.read("task", latest.cursor ?? undefined);
    expect(middle.turns).toEqual([large]);
    expect((await h.read("task", middle.cursor ?? undefined)).turns).toEqual([turn(0)]);
  });
  it("超出单回合预算时拒绝，原记录保持可读", async () => {
    const h = await fixture();
    await h.replace("task", turns(1));
    const huge = { ...turn(1), error: "字".repeat(1_400_000) };
    await expect(h.append("task", huge)).rejects.toThrow("预算");
    expect((await h.read("task")).turns).toHaveLength(1);
  });
  it("终态提交重试保持幂等，拒绝同身份内容冲突", async () => {
    const h = await fixture();
    await h.append("task", turn(1));
    await h.append("task", turn(1));
    expect((await h.read("task")).turns).toHaveLength(1);
    await expect(h.append("task", { ...turn(1), error: "冲突" })).rejects.toThrow("冲突");
  });
  it("重启后追加与不相邻的近期重试无需重新解析历史页", async () => {
    const h = await fixture();
    await h.replace("task", turns(400));
    const writer = new AcpHistory(h.directory);
    const read = vi.spyOn(writer, "read");
    await writer.append("task", turn(400));
    await writer.append("task", turn(398));
    await expect(writer.append("task", { ...turn(398), error: "冲突" })).rejects.toThrow("冲突");
    expect(read).not.toHaveBeenCalled();
    expect((await h.read("task")).turns.at(-1)?.id).toBe("400");
  });
  it("兼容旧版指针，首次追加生成近期提交凭证", async () => {
    const h = await fixture();
    await h.replace("task", turns(25));
    const [directory] = await readdir(h.directory);
    if (!directory) throw new Error("缺少历史目录");
    const path = join(h.directory, directory, "current");
    const { generation, end } = JSON.parse(await readFile(path, "utf8")) as {
      generation: string;
      end: number;
    };
    await writeFile(path, JSON.stringify({ generation, end }));
    const read = vi.spyOn(h, "read");
    await h.append("task", turn(25));
    await h.append("task", turn(24));
    expect(read).toHaveBeenCalledOnce();
    expect((await h.read("task")).turns.at(-1)?.id).toBe("25");
  });
  it("删除投影只清理目标任务，不影响其他任务", async () => {
    const h = await fixture();
    await h.replace("a", turns(2));
    await h.replace("b", turns(1));
    await h.deleteTask("a");
    expect((await h.read("a")).turns).toEqual([]);
    expect((await h.read("b")).turns).toHaveLength(1);
  });
  it("重复重放有界保留版本，近期游标继续可读而淘汰游标明确失效", async () => {
    const h = await fixture();
    await h.replace("task", turns(25));
    const oldest = (await h.read("task")).cursor;
    for (let i = 0; i < 10; i++) await h.replace("task", turns(25));
    const recent = (await h.read("task")).cursor;
    await h.replace("task", turns(26));
    expect((await h.read("task", recent ?? undefined)).turns.map((entry) => entry.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
    await expect(h.read("task", oldest ?? undefined)).rejects.toThrow("失效");
    const [taskDirectory] = await readdir(h.directory);
    if (!taskDirectory) throw new Error("历史目录未创建");
    expect(
      (await readdir(join(h.directory, taskDirectory))).filter((name) => name.endsWith(".jsonl")),
    ).toHaveLength(2);
  });
});
