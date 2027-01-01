import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { prepareSearchFile } from "@codexly/workbench/open-search-file";

const file = {
  projectId: "p",
  projectName: "项目",
  rootPath: "/project",
  rootId: "r",
  path: "data.bin",
  name: "data.bin",
};
describe("search file opening", () => {
  it("falls back to the default application when text preview is unsupported", async () => {
    const client = {
      readProjectSourceFile: vi.fn().mockRejectedValue(new Error("binary")),
      openProject: vi.fn().mockResolvedValue({}),
    };
    const result = await prepareSearchFile(
      client,
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      file,
    );
    expect(result).toBeNull();
    expect(client.openProject).toHaveBeenCalledWith("p", "/project", {
      appId: "system-default",
      path: "data.bin",
    }, {});
  });
  it("does not read document formats into the WebView", async () => {
    const client = {
      readProjectSourceFile: vi.fn(),
      openProject: vi.fn().mockResolvedValue({}),
    };
    expect(
      await prepareSearchFile(client, new QueryClient(), {
        ...file,
        path: "report.docx",
      }),
    ).toBeNull();
    expect(client.readProjectSourceFile).not.toHaveBeenCalled();
    expect(client.openProject).toHaveBeenCalledTimes(1);
  });
});

it.each([["报告.PDF","pdf"],["Image.PNG","image"]])("直接显示搜索结果 %s，不预读文件", async (path,expected) => {
  const client = {
    readProjectSourceFile: vi.fn(),
    openProject: vi.fn(),
  };
  expect(await prepareSearchFile(client, new QueryClient(), { ...file, path })).toBe(
    expected,
  );
  expect(client.readProjectSourceFile).not.toHaveBeenCalled();
  expect(client.openProject).not.toHaveBeenCalled();
});
