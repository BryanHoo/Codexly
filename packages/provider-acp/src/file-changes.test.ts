import { resolve } from "node:path";
import { expect, it } from "vitest";
import { CodefreeOutput } from "../../codefree-o-acp/src/codefree-turn.js";
import { AcpEventProjection } from "./event-projection.js";
import { projectAcpFileChanges } from "./file-changes.js";

it("v1 Diff 保留中文路径，区分创建和清空，不能把空文件推断为删除", () => {
  const result = projectAcpFileChanges(
    [
      { type: "diff", path: "/repo/新建.ts", newText: "new" },
      { type: "diff", path: "/repo/清空.ts", oldText: "old", newText: "" },
    ],
    65536,
  );
  expect(result.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: "/repo/新建.ts", kind: "create" },
    { path: "/repo/清空.ts", kind: "update" },
  ]);
  expect(result[0]?.diff).toContain("+new");
  expect(result[1]?.diff).toContain("-old");
});

it("超预算保留路径，同一路径使用最新正文，文件数量有界", () => {
  const result = projectAcpFileChanges(
    [
      { type: "diff", path: "/a", oldText: "old", newText: "new" },
      { type: "diff", path: "/a", oldText: "new", newText: "latest" },
    ],
    65536,
  );
  expect(result).toHaveLength(1);
  expect(result[0]?.diff).toContain("+latest");
  expect(
    projectAcpFileChanges([{ type: "diff", path: "/a", newText: "large".repeat(100) }], 1)[0],
  ).toEqual({ path: "/a", kind: "create", diff: "" });
  expect(
    projectAcpFileChanges(
      Array.from({ length: 200 }, (_, i) => ({ type: "diff", path: `/${String(i)}`, newText: "" })),
      0,
    ),
  ).toHaveLength(128);
});

it("新建文件生成标准补丁，保留正文空行和文件末尾换行", () => {
  const [change] = projectAcpFileChanges(
    [{ type: "diff", path: "/repo/new.ts", newText: "first\n\nlast\n" }],
    65536,
  );
  expect(change?.diff).toBe("--- /dev/null\n+++ /repo/new.ts\n@@ -0,0 +1,3 @@\n+first\n+\n+last\n");
});

it("运行中的回合保留 CodeFree O 原生编辑补丁和新建文件正文", async () => {
  const projection = new AcpEventProjection("task", "turn", () => undefined);
  const cwd = resolve("project");
  const output = new CodefreeOutput((update) => {
    projection.update(update);
    return Promise.resolve();
  }, cwd);
  const patch =
    "Index: edit.txt\n===================================================================\n--- edit.txt\n+++ edit.txt\n@@ -2,1 +2,1 @@\n-old\n+new\n";
  const part = {
    id: "p",
    messageID: "m",
    type: "tool",
    callID: "edit",
    tool: "edit",
    state: {
      status: "completed",
      input: { filePath: "edit.txt" },
      output: "Edited file",
      metadata: { filediff: { file: "edit.txt", patch, additions: 1, deletions: 1 } },
    },
  };
  await output.part(part);
  await output.part({
    ...part,
    callID: "write",
    tool: "write",
    state: {
      status: "completed",
      input: { filePath: "new.txt", content: "hello\n" },
      output: "Wrote file",
      metadata: { filepath: "new.txt", exists: false },
    },
  });
  const snapshot = projection.snapshot();
  expect(snapshot.status).toBe("running");
  expect(snapshot.items.filter((item) => item.type === "file_change")).toMatchObject([
    {
      changes: [
        {
          path: resolve(cwd, "edit.txt"),
          kind: "update",
          diff: patch.slice(patch.indexOf("--- ")),
        },
      ],
    },
    {
      changes: [
        {
          path: resolve(cwd, "new.txt"),
          kind: "create",
          diff: `--- /dev/null\n+++ ${resolve(cwd, "new.txt")}\n@@ -0,0 +1,1 @@\n+hello\n`,
        },
      ],
    },
  ]);
});

it("AGY 大文件全文只传输修改行，回合完成后保留实际补丁", () => {
  const projection = new AcpEventProjection("task", "turn", () => undefined);
  const before = "leading unchanged line\n".repeat(4000);
  const after = "trailing unchanged line\n".repeat(4000);
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "edit",
    kind: "edit",
    name: "edit_file",
    status: "completed",
    content: [
      {
        type: "diff",
        path: "/project/file.txt",
        oldText: before + "old\n" + after,
        newText: before + "new\n" + after,
      },
    ],
  });
  const files = projection.snapshot().items.find((item) => item.type === "file_change");
  expect(files?.changes[0]?.diff).toBe(
    "--- /project/file.txt\n+++ /project/file.txt\n@@ -4001,1 +4001,1 @@\n-old\n+new\n",
  );
  expect(projection.finish("end_turn").items).toContainEqual(files);
});
