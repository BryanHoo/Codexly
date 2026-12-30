import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";

import { MessageResponse as WebResponse } from "../../../apps/web/src/shared/components/agent/message-response.js";
import { TimelineImageProvider as WebProvider } from "../../../apps/web/src/features/workbench/components/timeline-image-provider.js";
import { ProjectDataContext as WebProject } from "../../../apps/web/src/features/projects/project-context-state.js";
import { MessageResponse as DesktopResponse } from "../../src/shared/components/agent/message-response.js";
import { TimelineImageProvider as DesktopProvider } from "../../src/features/workbench/components/timeline-image-provider.js";
import { ProjectDataContext as DesktopProject } from "../../src/features/projects/project-context-state.js";
import { render } from "./render-component.js";
import { i18n } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";

describe.each([
  { name: "Web", Response: WebResponse, Provider: WebProvider, Project: WebProject },
  {
    name: "Desktop",
    Response: DesktopResponse,
    Provider: DesktopProvider,
    Project: DesktopProject,
  },
])("$name chat file preview", ({ Response, Provider, Project }) => {
  it("点击项目外的文件链接时保留父目录、空格和行号，交由宿主授权", async () => {
    const onOpen = vi.fn();
    const resolveImage = vi.fn(() => "/preview.png");
    await using screen = await render(
      <TooltipProvider>
        <Response mode="static" onOpenFileReference={onOpen} resolveImage={resolveImage}>
          {"[报告](../Downloads/报告%20明细.md:12) [表格](../../out/100%25.xlsx) [文档](..\\out\\report.docx) [沙箱](sandbox:/mnt/data/a%20b.pdf) [远端](sandbox://server/a.pdf) ![图](../out/chart.png)"}
        </Response>
      </TooltipProvider>,
    );
    await screen.getByRole("button", { name: /报告/u }).click();
    expect(onOpen).toHaveBeenLastCalledWith({ path: "../Downloads/报告 明细.md", lineNumber: 12 });
    await screen.getByRole("button", { name: "表格" }).click();
    expect(onOpen).toHaveBeenLastCalledWith({ path: "../../out/100%.xlsx", lineNumber: null });
    await screen.getByRole("button", { name: "文档" }).click();
    expect(onOpen).toHaveBeenLastCalledWith({ path: "..\\out\\report.docx", lineNumber: null });
    await screen.getByRole("button", { name: "沙箱" }).click();
    expect(onOpen).toHaveBeenLastCalledWith({ path: "/mnt/data/a b.pdf", lineNumber: null });
    expect(screen.container.querySelectorAll("[data-file-reference]")).toHaveLength(4);
    expect(resolveImage).toHaveBeenCalledWith("../out/chart.png");
  });

  it("previews a shortened filename from a nested workspace directory", async () => {
    await page.viewport(1280, 900);
    const path = "src/assets/css/variables.less";
    const project = {
      projects: [],
      client: {
        searchProjectFiles: async (_project: string, root: string, query: string) => ({
          data: root === "/worktrees/task" && query === "variables.less" ? [{ path }] : [],
        }),
        readProjectSourceFile: async (_project: string, _root: string, requested: string) => {
          if (requested !== path) throw new Error("PROJECT_FILE_NOT_FOUND");
          return { path, content: "nestedStyle", nextCursor: null };
        },
      },
    };
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <Project.Provider value={project as unknown as React.ContextType<typeof Project>}>
          <TooltipProvider>
            <Provider projectId="project" taskId="task" rootPath="/worktrees/task">
              <Response mode="static" onOpenFileReference={vi.fn()} previewFileReferences>
                {"`variables.less`"}
              </Response>
            </Provider>
          </TooltipProvider>
        </Project.Provider>
      </QueryClientProvider>,
    );
    await userEvent.hover(screen.getByRole("button", { name: /variables\.less/u }));
    const preview = page.getByRole("region", { name: "variables.less" });
    await expect.element(preview.getByText("nestedStyle")).toBeVisible();
  });

  it("shows the workspace's missing-file message in a compact preview", async () => {
    await i18n.changeLanguage("zh-CN");
    const readProjectSourceFile = vi.fn().mockRejectedValue({ code: "PROJECT_FILE_NOT_FOUND" });
    const project = { projects: [], client: { readProjectSourceFile } };
    const onOpen = vi.fn();
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <Project.Provider value={project as unknown as React.ContextType<typeof Project>}>
          <TooltipProvider>
            <Provider projectId="project" taskId="task" rootPath="/worktrees/task">
              <Response mode="static" onOpenFileReference={onOpen} previewFileReferences>
                {"[missing.ts](/worktrees/task/missing.ts:23)"}
              </Response>
            </Provider>
          </TooltipProvider>
        </Project.Provider>
      </QueryClientProvider>,
    );
    await userEvent.hover(screen.getByRole("button", { name: /missing\.ts/u }));
    const preview = page.getByRole("region", { name: "missing.ts" });
    await expect
      .element(preview.getByRole("alert"))
      .toHaveTextContent(
        "找不到此文件。请检查文件路径，确认文件已保存到运行 Codexly 的电脑上，且未被移动或改名。",
      );
    expect(preview.element().getBoundingClientRect().height).toBeLessThan(200);
    await expect.element(preview.getByRole("button", { name: "重试" })).not.toBeInTheDocument();
  });

  it("retains loaded lines and retries a failed source page from the keyboard", async () => {
    await i18n.changeLanguage("zh-CN");
    const path = "/worktrees/task/retry.ts";
    const readProjectSourceFile = vi
      .fn()
      .mockResolvedValueOnce({ path, content: "first page\n", nextCursor: 11 })
      .mockRejectedValueOnce({ code: "SOURCE_FILE_NOT_FOUND" })
      .mockResolvedValueOnce({ path, content: "second page", nextCursor: null });
    const project = { projects: [], client: { readProjectSourceFile } };
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <Project.Provider value={project as unknown as React.ContextType<typeof Project>}>
          <TooltipProvider>
            <Provider projectId="project" taskId="task" rootPath="/worktrees/task">
              <Response mode="static" onOpenFileReference={vi.fn()} previewFileReferences>
                {`[retry.ts](${path}:3)`}
              </Response>
            </Provider>
          </TooltipProvider>
        </Project.Provider>
      </QueryClientProvider>,
    );
    (screen.getByRole("button", { name: /retry\.ts/u }).element() as HTMLElement).focus();
    const preview = page.getByRole("region", { name: "retry.ts" });
    await expect.element(preview.getByRole("alert")).toHaveTextContent("加载更多内容失败");
    await expect.element(preview.getByText("first page", { exact: true })).toBeVisible();
    const retry = preview.getByRole("button", { name: "重试" });
    await userEvent.keyboard("{Tab}{Tab}{Tab}");
    await expect.element(retry).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(preview.getByText("second page", { exact: true })).toBeVisible();
    await expect.element(preview.getByRole("alert")).not.toBeInTheDocument();
    expect(readProjectSourceFile.mock.calls.map((call) => call[3])).toEqual([undefined, 11, 11]);
  });

  it("reads on hover, locates a paged line, and keeps both scroll axes inside the card", async () => {
    await page.viewport(900, 700);
    const path = "/worktrees/task/docs/guide.md";
    const makeLines = (start: number) =>
      Array.from(
        { length: 60 },
        (_, index) => `Line ${start + index} ${"long source ".repeat(24)}\n`,
      ).join("");
    const readProjectSourceFile = vi.fn(
      async (_projectId: string, _rootPath: string, requestedPath: string, cursor?: number) => ({
        path: requestedPath,
        content: makeLines(cursor === undefined ? 1 : 61),
        nextCursor: cursor === undefined ? 4096 : null,
      }),
    );
    const project = { projects: [], client: { readProjectSourceFile } };
    const onOpen = vi.fn();
    const queryClient = new QueryClient();
    await using screen = await render(
      <QueryClientProvider client={queryClient}>
        <Project.Provider value={project as unknown as React.ContextType<typeof Project>}>
          <TooltipProvider>
            <Provider projectId="project" taskId="task" rootPath="/worktrees/task">
              <Response mode="streaming" onOpenFileReference={onOpen}>
                {`[Streaming] Most recent file: [live.md](${path}:85)`}
              </Response>
              <Response mode="static" onOpenFileReference={onOpen} previewFileReferences>
                {`Updated [guide.md](${path}:85)`}
              </Response>
            </Provider>
          </TooltipProvider>
        </Project.Provider>
      </QueryClientProvider>,
    );
    const live = screen.getByRole("button", { name: /live\.md/u });
    await userEvent.hover(live);
    expect(readProjectSourceFile).not.toHaveBeenCalled();
    const file = screen.getByRole("button", { name: /guide\.md/u });
    await expect.element(file).toBeVisible();
    expect(readProjectSourceFile).not.toHaveBeenCalled();
    await userEvent.hover(file);

    const preview = page.getByRole("region", { name: "guide.md" });
    await expect.element(preview).toBeVisible();
    const highlighted = preview.locator('[data-code-line="85"][data-highlighted="true"]');
    await expect.element(highlighted).toHaveTextContent("Line 85");
    expect(readProjectSourceFile.mock.calls.map((args) => args.slice(0, 4))).toEqual([
      ["project", "/worktrees/task", path, undefined],
      ["project", "/worktrees/task", path, 4096],
    ]);
    const viewport = preview.locator("pre").element().parentElement!;
    expect(viewport.scrollTop).toBeGreaterThan(0);
    const lineBounds = highlighted.element().getBoundingClientRect();
    const viewportBounds = viewport.getBoundingClientRect();
    expect(lineBounds.top).toBeGreaterThanOrEqual(viewportBounds.top);
    expect(lineBounds.bottom).toBeLessThanOrEqual(viewportBounds.bottom);
    await userEvent.hover(preview.getByRole("button"));
    const initialTop = viewport.scrollTop;
    viewport.scrollBy(120, 96);
    await expect.poll(() => viewport.scrollTop).toBeGreaterThan(initialTop);
    expect(viewport.scrollLeft).toBeGreaterThan(0);

    await userEvent.click(preview.getByRole("button"));
    expect(onOpen).toHaveBeenCalledWith({ lineNumber: 85, path });
    await expect.element(preview).not.toBeInTheDocument();

    (file.element() as HTMLElement).focus();
    await expect.element(preview).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(preview.getByRole("button")).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(preview).not.toBeInTheDocument();
    await expect.element(file).toHaveFocus();
    expect(readProjectSourceFile).toHaveBeenCalledTimes(2);
  });
});
