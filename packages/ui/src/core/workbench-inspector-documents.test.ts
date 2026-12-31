import { expect, it } from "vitest";
import { openDocumentLink, type InspectorDocument } from "./workbench-inspector-documents.js";

it("后台文件的子链接沿用原任务或搜索目录，外部应用不创建编辑标签", () => {
  const opened: InspectorDocument[] = [];
  const open = (document: InspectorDocument) => {
    opened.push(document);
  };
  const source = {
    id: "a",
    kind: "source",
    reference: { path: "a.md", lineNumber: null },
  } as const;
  openDocumentLink(open, { ...source, taskId: "original" }, "b.md");
  openDocumentLink(open, { ...source, projectId: "other", rootPath: "/original" }, "c.png");
  openDocumentLink(open, source, "d.zip");
  expect(opened).toMatchObject([
    { kind: "source", taskId: "original", reference: { path: "b.md" } },
    { kind: "image", projectId: "other", rootPath: "/original", reference: { path: "c.png" } },
  ]);
});
