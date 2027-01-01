import { Toaster } from "@codexly/ui/core/toaster";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { render } from "../../../../tests/browser/render-component.js";
import { i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { ProjectSourcePanel as Panel } from "@codexly/workbench/views/project-source-panel";

describe("文件预览失败", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  const preview = (sourceError: Error, file = "V10__align_db_standard.sql") => {
    const client = {
      readProjectTextFile: vi.fn().mockRejectedValue(new Error("Text file is unavailable")),
      readProjectSourceFile: vi
        .fn()
        .mockRejectedValueOnce(sourceError)
        .mockResolvedValue({ content: "SELECT 1;", path: file, nextCursor: null }),
    } as unknown as Parameters<typeof Panel>[0]["client"];
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return (
      <QueryClientProvider client={cache}>
        <TooltipProvider>
          <Toaster />
          <Panel
            client={client}
            projectId="project"
            rootPath="/workspace"
            previewKind="source"
            reference={{ path: file, lineNumber: null }}
          />
        </TooltipProvider>
      </QueryClientProvider>
    );
  };

  it.each([
    ["PROJECT_PATH_OUTSIDE_WORKSPACE", "当前连接无权访问"],
    ["PROJECT_FILE_PERMISSION_DENIED", "系统拒绝"],
  ])("访问受限 %s 时显示实际原因，并允许复制聊天中的文件路径", async (code,reason) => {
    const file = "/Downloads/项目报告 100%.md";
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      await using screen = await render(
        preview(Object.assign(new Error("Request is invalid"), { code }), file),
      );
      await expect.element(screen.getByRole("alert")).toHaveTextContent(
        reason,
      );
      await expect.element(screen.getByRole("button", { name: "重试", exact: true })).not.toBeInTheDocument();
      await screen.getByRole("button", { name: "复制路径" }).click();
      expect(write).toHaveBeenCalledWith(file);
    } finally {
      write.mockRestore();
    }
  });

  it("缺少 SQL 文件时提示检查路径和保存位置", async () => {
    await using screen = await render(
      preview(Object.assign(new Error("Project file was not found"), { code: "PROJECT_FILE_NOT_FOUND" })),
    );
    const alert = screen.getByRole("alert");
    await expect.element(alert).toHaveTextContent("找不到此文件");
    await expect.element(alert).toHaveTextContent("检查文件路径");
    await expect.element(screen.getByText(/查看和复制文件内容|请检查连接/)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "重试编辑" })).not.toBeInTheDocument();
  });

  it("重试读取成功后显示正文和只读提示", async () => {
    await using screen = await render(preview(new Error("Read failed")));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("无法加载源文件");
    await screen.getByRole("button", { name: "重试", exact: true }).click();
    await expect
      .element(screen.getByText("你仍可查看和复制文件内容。", { exact: false }))
      .toBeVisible();
    await expect
      .poll(() => screen.container.querySelector("[data-code-line]")?.textContent)
      .toContain("SELECT 1;");
    await expect.element(screen.getByRole("button", { name: "重试编辑" })).toBeVisible();
  });
});
