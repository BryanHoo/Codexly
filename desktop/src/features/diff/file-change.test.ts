import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { AgentFileChangeSchema } from "@/protocol/index.js";
import { countFileChangeLines, summarizeFileChanges } from "@codexly/ui/core/file-change";

it("只读取原生统计，不扫描 Diff 正文", () => {
  const change = {
    path: "sample.txt", kind: "update" as const,
    stats: { additions: 12, removals: 7 },
    get diff(): string { throw new Error("渲染统计不应读取正文"); },
  };
  expect(countFileChangeLines(change)).toEqual({ additions: 12, removals: 7 });
});

it("新统计必须为非负整数，历史记录缺失时允许读取原补丁", () => {
  const change = { path: "sample.txt", kind: "update", diff: "" };
  expect(Value.Check(AgentFileChangeSchema, change)).toBe(true);
  expect(countFileChangeLines({...change,kind:"update",diff:"@@ -1 +1 @@\n-old\n+new"})).toEqual({additions:1,removals:1});
  expect(Value.Check(AgentFileChangeSchema, { ...change, stats: { additions: 1, removals: 0 } })).toBe(true);
  for (const additions of [-1, 1.5]) {
    expect(Value.Check(AgentFileChangeSchema, { ...change, stats: { additions, removals: 0 } })).toBe(false);
  }
});

it("同路径重复修改只汇总最终原生统计，并保留首次位置", () => {
  const change = { path: "src/a.ts", kind: "update" as const, diff: "", stats: { additions: 8, removals: 3 } };
  const other = { ...change, path: "src/b.ts", stats: { additions: 1, removals: 1 } };
  const latest = { ...change, path: "src\\a.ts", stats: { additions: 2, removals: 0 } };
  expect(summarizeFileChanges([change, other, latest])).toEqual({ additions: 3, removals: 1, changes: [latest, other] });
});

describe("原生统计汇总", () => {
  it("汇总新增、删除与修改文件", () => {
    expect(summarizeFileChanges([
      { path: "new.txt", kind: "create", diff: "first\nsecond\n", stats: { additions: 2, removals: 0 } },
      { path: "old.txt", kind: "delete", diff: "old\n", stats: { additions: 0, removals: 1 } },
      { path: "edit.txt", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new\n", stats: { additions: 1, removals: 1 } },
    ])).toMatchObject({ additions: 3, removals: 2 });
  });
});

it("回复变更汇总不包含系统元数据", () => {
  const visible = {path: ".gitignore", diff: "+*.log", kind: "create" as const, stats: {additions: 1, removals: 0}};
  const hidden = {path: "nested/._main.ts", diff: "+metadata", kind: "create" as const, stats: {additions: 1, removals: 0}};
  expect(summarizeFileChanges([hidden, visible])).toEqual({changes: [visible], additions: 1, removals: 0});
});

it("已完成的空更新不进入文件汇总，也不覆盖同文件真实修改", () => {
  const real = {path: "main.ts", kind: "update" as const, diff: "@@ -1 +1 @@\n-old\n+new", stats: {additions: 1, removals: 1}};
  const empty = {...real, diff: "", stats: {additions: 0, removals: 0}};
  expect(summarizeFileChanges([empty]).changes).toEqual([]);
  expect(summarizeFileChanges([real, empty]).changes).toEqual([real]);
});
