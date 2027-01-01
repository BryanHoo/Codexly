import "../../src/shared/styles/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { TooltipProvider } from "../../src/shared/components/core/tooltip.js";
import { nativeClient } from "../../src/features/projects/project-query-contracts.js";
import { i18n } from "@codexly/workbench/i18n";
import { WorkbenchClientContext } from "@codexly/workbench/views/project-context-state";
import { AccessContext } from "@codexly/workbench/access-context";
import { MessageFileAttachment } from "@codexly/workbench/views/message-file-attachment";

it("接续记录在当前会话预览中文，关闭后仍能操作附件", async () => {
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
});

const button = { name: "打开附件 接续记录.md" };
function preview(mode: "local" | "lan") {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <WorkbenchClientContext value={nativeClient}>
        <AccessContext
          value={{
            status: { mode, version: 1, authenticated: true },
            error: null,
            loading: false,
            pairing: false,
            logout: vi.fn(),
            pair: vi.fn(),
            retry: vi.fn(),
          }}
        >
          <MessageFileAttachment
            attachment={{
              id: "history-record",
              kind: "file",
              name: "接续记录.md",
              mediaType: "text/markdown",
              size: 2 * 1024 * 1024,
            }}
            projectId="project"
            taskId="task"
            url="/v1/projects/project/tasks/task/attachments/history-record"
          />
        </AccessContext>
      </WorkbenchClientContext>
    </QueryClientProvider>
  );
}

async function failRead(screen: Awaited<ReturnType<typeof render>>) {
  using request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 416 }));
  await screen.getByRole("button", button).click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(request).toHaveBeenCalledOnce();
  return screen.getByRole("dialog");
}

it("本机接续记录预览失败后通过当前任务的授权入口打开原件", async () => {
  using open = vi
    .spyOn(nativeClient, "openTaskAttachment")
    .mockResolvedValue({ attachmentId: "history-record", status: "opened" });
  await i18n.changeLanguage("zh-CN");
  await using screen = await render(preview("local"));
  const dialog = await failRead(screen);
  expect(open).not.toHaveBeenCalled();
  await dialog.getByRole("button", button).click();
  expect(open).toHaveBeenCalledWith("project", "task", "history-record");
});

it("配对访问接续记录预览失败后只允许下载", async () => {
  await i18n.changeLanguage("zh-CN");
  await using screen = await render(preview("lan"));
  const dialog = await failRead(screen);
  await expect
    .element(dialog.getByRole("link", { name: "下载附件 接续记录.md" }))
    .toHaveAttribute("href", "/v1/projects/project/tasks/task/attachments/history-record");
  expect(dialog.getByRole("button", button).all()).toHaveLength(0);
});
