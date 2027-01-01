import { describe, expect, it } from "vitest";
import { parsePatchFiles } from "@pierre/diffs";
import { normalizeFileChangePatch } from "@codexly/frontend-core/file-change-patch";

import { countFileChangeLines, summarizeFileChanges } from "@codexly/ui/core/file-change";

describe("file change view model", () => {
  it.each(["create", "update"] as const)(
    "解析旧 ACP 空原文补丁（%s），并保留真正新增的空行",
    (kind) => {
      const path = "/repo/new file.ts";
      const diff = `--- ${path}\n+++ ${path}\n@@ -1,0 +1,3 @@\n\n+first\n+\n+last`;
      const patch = normalizeFileChangePatch({ diff, kind, path });
      const file = parsePatchFiles(patch, undefined, true)[0]?.files[0];
      expect(file?.additionLines).toEqual(["first\n", "\n", "last"]);
    },
  );

  it.each([false, true])("保留尾部空白上下文，确保补丁可解析（已有文件头：%s）", (headers) => {
    const body = "@@ -71,2 +71,3 @@\n \n+added\n /**\n@@ -75,2 +76,2 @@\n-old\n+new  \n \n";
    const diff = (headers ? "--- a/a.ts\n+++ b/a.ts\n" : "") + body;
    const patch = normalizeFileChangePatch({ path: "a.ts", kind: "update", diff });
    const file = parsePatchFiles(patch, undefined, true)[0]?.files[0];
    expect(file?.hunks).toHaveLength(2);
    expect(patch.endsWith(body)).toBe(true);
  });
  it("counts patch body lines without counting file headers", () => {
    expect(
      countFileChangeLines({
        diff: "--- a/package.json\n+++ b/package.json\n@@ -1,2 +1,3 @@\n-old\n+new\n+next",
        kind: "update",
        path: "package.json",
      }),
    ).toEqual({ additions: 2, removals: 1 });
  });

  it("counts canonical created and deleted file patches", () => {
    expect(
      countFileChangeLines({
        diff: "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+first\n+second",
        kind: "create",
        path: "new.ts",
      }),
    ).toEqual({ additions: 2, removals: 0 });
    expect(
      countFileChangeLines({
        diff: "--- a/old.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-second",
        kind: "delete",
        path: "old.ts",
      }),
    ).toEqual({ additions: 0, removals: 2 });
  });

  it("normalizes a line-only provider diff into a renderable unified patch", () => {
    const patch = normalizeFileChangePatch({
      diff: "-const oldValue = true;\n+const nextValue = true;",
      kind: "update",
      path: "src/config.ts",
    });

    expect(patch).toContain("--- a/src/config.ts");
    expect(patch).toContain("+++ b/src/config.ts");
    expect(patch).toContain("@@ -1,1 +1,1 @@");
    expect(patch).toContain("-const oldValue = true;");
    expect(patch).toContain("+const nextValue = true;");
  });

  it("preserves a canonical created file patch for the diff renderer", () => {
    const patch = "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+first\n+-second";
    expect(normalizeFileChangePatch({ diff: patch, kind: "create", path: "src/new.ts" })).toBe(
      patch,
    );
  });

  it("summarizes unique files with their latest response diff", () => {
    const firstChange = {
      diff: "@@ -1 +1 @@\n-old\n+middle",
      kind: "update" as const,
      path: "src\\config.ts",
    };
    const latestChange = {
      diff: "@@ -1 +1,2 @@\n-middle\n+new\n+next",
      kind: "update" as const,
      path: "src/config.ts",
    };
    const createdChange = {
      diff: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+first\n+second",
      kind: "create" as const,
      path: "src/new.ts",
    };

    expect(summarizeFileChanges([firstChange, latestChange, createdChange])).toEqual({
      additions: 4,
      changes: [latestChange, createdChange],
      removals: 1,
    });
  });
});

it("回复变更汇总不包含系统元数据", () => {
  const visible = {
    path: ".gitignore",
    diff: "+*.log",
    kind: "create" as const,
    stats: { additions: 1, removals: 0 },
  };
  const hidden = {
    path: "nested/._main.ts",
    diff: "+metadata",
    kind: "create" as const,
    stats: { additions: 1, removals: 0 },
  };
  expect(summarizeFileChanges([hidden, visible])).toEqual({
    changes: [visible],
    additions: 1,
    removals: 0,
  });
});

it("已完成的空更新不进入文件汇总，也不覆盖同文件真实修改", () => {
  const real = {
    path: "main.ts",
    kind: "update" as const,
    diff: "@@ -1 +1 @@\n-old\n+new",
    stats: { additions: 1, removals: 1 },
  };
  const empty = { ...real, diff: "", stats: { additions: 0, removals: 0 } };
  expect(summarizeFileChanges([empty]).changes).toEqual([]);
  expect(summarizeFileChanges([real, empty]).changes).toEqual([real]);
});
