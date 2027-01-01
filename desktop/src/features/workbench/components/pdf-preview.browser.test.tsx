import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { WorkbenchClientContext } from "@codexly/workbench/views/project-context-state";
import { configureProjectFileWindow } from "@codexly/workbench/project-file-popup";
import { ProjectFilePopupPage } from "@codexly/workbench/views/project-file-popup-page";
import { PdfPreview } from "@codexly/ui/core/pdf-preview";
import { i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { CodexlyClient } from "../../projects/project-query-contracts.js";
import { MessageFileAttachment } from "@codexly/workbench/views/message-file-attachment";
import { ProjectSourcePanel } from "@codexly/workbench/views/project-source-panel";
import "../../../shared/styles/globals.css";

const labels = { open: "打开 PDF", unavailable: "当前环境不支持内嵌 PDF" };
const src = "data:application/pdf;base64,JVBERi0xLjcKJSVFT0Y=";

afterEach(() => {
  configureProjectFileWindow(undefined);
  Reflect.deleteProperty(navigator, "pdfViewerEnabled");
});

it("聊天 PDF 仅在点击后挂载原生预览，关闭后释放 iframe", async () => {
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: true });
  await i18n.changeLanguage("zh-CN");
  await using screen = await render(
    <MessageFileAttachment
      attachment={{
        id: "/tmp/report.pdf",
        kind: "file",
        mediaType: "application/pdf",
        name: "报告.pdf",
        size: 8 * 1024 * 1024,
      }}
      url={src}
    />,
  );
  expect(document.querySelector("iframe")).toBeNull();
  await screen.getByRole("button", { name: "报告.pdf" }).click();
  await expect.poll(() => document.querySelector("iframe")?.getAttribute("src")).toBe(src);
  await screen.getByRole("button", { name: "关闭 PDF 预览" }).click();
  await expect.poll(() => document.querySelector("iframe")).toBeNull();
});

it("PDF 文件预览保留任务目录，避免调用源码和图片读取", async () => {
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: true });
  const getProjectPdfFileUrl = vi.fn().mockReturnValue(src);
  const readProjectSourceFile = vi.fn();
  const getProjectImageFileUrl = vi.fn();
  const client = {
    getProjectPdfFileUrl,
    readProjectSourceFile,
    getProjectImageFileUrl,
    openProject: vi.fn(),
  } as unknown as CodexlyClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await using _rendered1 = await render(
    <QueryClientProvider client={cache}>
      <TooltipProvider>
        <ProjectSourcePanel
          client={client}
          previewKind="pdf"
          projectId="project"
          rootPath="/worktree"
          taskId="task"
          reference={{ path: "报告.PDF", lineNumber: null }}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await expect.poll(() => document.querySelector("iframe")?.getAttribute("src")).toBe(src);
  expect(document.querySelector("[data-pdf-preview]")?.textContent).not.toContain(labels.open);
  expect(getProjectPdfFileUrl).toHaveBeenCalledWith("project", "/worktree", "报告.PDF","task");
  expect(readProjectSourceFile).not.toHaveBeenCalled();
  expect(getProjectImageFileUrl).not.toHaveBeenCalled();
  cache.clear();
});

it("不支持内嵌 PDF 时保留明确提示和打开动作", async () => {
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: false });
  const onOpen = vi.fn();
  await using screen = await render(
    <PdfPreview name="报告.pdf" src={src} labels={labels} onOpen={onOpen} />,
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent(labels.unavailable);
  expect(document.querySelector("iframe")).toBeNull();
  await screen.getByRole("button", { name: labels.open }).click();
  expect(onOpen).toHaveBeenCalledOnce();
});

it("独立文件窗口通过受限连接打开 PDF，保留任务授权并释放关闭监听", async () => {
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: false });
  await i18n.changeLanguage("zh-CN");
  const openProject = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn();
  const cleanup = vi.fn();
  configureProjectFileWindow({ open: vi.fn(), close, registerCloseGuard: async () => cleanup });
  const client = { getProjectPdfFileUrl: () => src, openProject } as unknown as CodexlyClient;
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkbenchClientContext value={client}>
        <TooltipProvider>
          <ProjectFilePopupPage
            projectId="project"
            search={{ lineNumber: null, path: "报告.pdf", rootPath: "/root", taskId: "task", previewKind: "pdf" }}
          />
        </TooltipProvider>
      </WorkbenchClientContext>
    </QueryClientProvider>,
  );
  await screen.getByRole("button", { name: labels.open, exact: true }).click();
  expect(openProject).toHaveBeenCalledExactlyOnceWith("project", "/root", {
    appId: "system-default", path: "报告.pdf", taskId: "task",
  }, {});
  await screen.getByRole("button", { name: i18n.t("projectDialog.closePdfPreview", {ns:"workbench"}) }).click();
  expect(close).toHaveBeenCalledOnce();
  await screen.unmount();
  expect(cleanup).toHaveBeenCalledOnce();
});
