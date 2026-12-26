import "../../src/shared/styles/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { TooltipProvider } from "../../src/shared/components/core/tooltip.js";
import { nativeClient } from "../../src/features/projects/project-query-contracts.js";
import { i18n as desktopI18n } from "../../src/i18n/i18n.js";
import { i18n as webI18n } from "../../../apps/web/src/i18n/i18n.js";
import { MessageFileAttachment as DesktopAttachment } from "../../src/features/workbench/components/message-file-attachment.js";
import { MessageFileAttachment as WebAttachment } from "../../../apps/web/src/features/workbench/components/message-file-attachment.js";

it.each([
  ["桌面", DesktopAttachment, desktopI18n],
  ["Web", WebAttachment, webI18n],
] as const)(
  "%s 接续记录在当前会话预览中文，关闭后仍能操作附件",
  async (_, MessageFileAttachment, i18n) => {
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <MessageFileAttachment
            attachment={{
              id: "history-record",
              kind: "text",
              name: "接续记录.md",
              mediaType: "text/plain",
              size: 20,
            }}
            url={`data:text/plain,${encodeURIComponent("# 接续记录\n中文需求")}`}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(document.querySelector("a[download]")).toBeNull();
    const button = screen.getByRole("button", { name: "打开附件 接续记录.md" });
    await button.click();
    await expect
      .poll(() => document.querySelector('[role="dialog"]')?.textContent)
      .toContain("中文需求");
    await screen.getByRole("button", { name: "关闭源文件" }).click();
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();
    await expect.element(button).toBeVisible();
  },
);

it("桌面端接续记录分页失败后仍可通过任务授权入口打开原件", async () => {
  await desktopI18n.changeLanguage("zh-CN");
  using request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 416 }));
  const open = vi
    .spyOn(nativeClient, "openTaskAttachment")
    .mockResolvedValue({ attachmentId: "history-record", status: "opened" });
  try {
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <DesktopAttachment
          attachment={{
            id: "history-record",
            kind: "file",
            name: "接续记录.md",
            mediaType: "text/markdown",
            size: 2 * 1024 * 1024,
          }}
          projectId="project"
          taskId="task"
          url="task-attachment://localhost/read"
        />
      </QueryClientProvider>,
    );
    const button = { name: "打开附件 接续记录.md" };
    await screen.getByRole("button", button).click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(request).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    await screen.getByRole("dialog").getByRole("button", button).click();
    expect(open).toHaveBeenCalledWith("project", "task", "history-record");
  } finally {
    open.mockRestore();
  }
});
