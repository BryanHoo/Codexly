import { useLayoutEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { userEvent } from "vitest/browser";
import { useWorkbenchDocuments } from "@codexly/ui/core/workbench-inspector-documents";
import { WorkbenchDocumentWorkspace as DesktopWorkspace } from "../../src/features/workbench/components/workbench-document-workspace.js";
import { WorkbenchDocumentWorkspace as WebWorkspace } from "../../../apps/web/src/features/workbench/components/workbench-document-workspace.js";
import { TooltipProvider } from "../../src/shared/components/core/tooltip.js";
import "../../src/shared/styles/globals.css";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ history: { block: () => () => {} } }),
}));

const root = "/workspace/ld-framework";
const skillPath = `${root}/.agents/skills/lowcode-production-form/SKILL.md`;
// 使用用户文件中的实际链接结构，经过工作区、预览面板及真实 Markdown 渲染链。
const skill =
  "# 生产级低代码表单配置\n\n[平台契约](references/platform-contract.md)\n\n[WebMCP 工作流](references/webmcp.md)\n\n[物料表](references/materials.xlsx)";

describe.each([
  ["桌面", DesktopWorkspace],
  ["Web", WebWorkspace],
] as const)("%s 中间文档标签页链接", (_, Workspace) => {
  it("从 SKILL.md 打开参考文档并可继续跳转，非预览格式交给宿主", async () => {
    localStorage.setItem(
      "codexly:workbench:markdown-preview:v1",
      JSON.stringify({ preview: true, version: 1 }),
    );
    const setOpen = vi.fn();
    const openProject = vi.fn().mockResolvedValue({});
    const client = {
      openProject,
      readProjectTextFile: vi.fn().mockImplementation((_project, _root, path: string) =>
        Promise.resolve({
          path,
          version: "a".repeat(64),
          content: path === skillPath ? skill : "# 已打开平台契约\n\n[返回技能](../SKILL.md)",
        }),
      ),
    };
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Harness() {
      // 初始链接来自另一任务。后续点击必须使用原任务与工作树，不能依赖当前路由。
      const documents = useWorkbenchDocuments(
        "project",
        "other-task",
        "/other-root",
        setOpen,
        setOpen,
      );
      const { openInspectorDocument } = documents;
      useLayoutEffect(() => {
        openInspectorDocument({
          id: "skill",
          kind: "source",
          reference: { path: skillPath, lineNumber: null },
          rootPath: root,
          taskId: "original",
        });
      }, [openInspectorDocument]);
      const context = { ...documents, client, openFileDiff: vi.fn() } as unknown as Parameters<
        typeof Workspace
      >[0]["context"];
      return (
        <Workspace context={context} enabled projectId="project">
          <p>聊天正文</p>
        </Workspace>
      );
    }
    await using screen = await render(
      <QueryClientProvider client={cache}>
        <TooltipProvider>
          <div style={{ height: 700, width: 960 }}>
            <Harness />
          </div>
        </TooltipProvider>
      </QueryClientProvider>,
    );
    // 桌面偏好来自原生存储，直接操作真实预览按钮，不依赖浏览器 localStorage 模拟原生偏好。
    if (_ === "桌面") {
      await userEvent.click(screen.getByRole("button", { name: /预览 Markdown|Preview Markdown/ }));
    }
    await expect
      .poll(() => screen.container.querySelector(".file-markdown")?.textContent, { timeout: 5000 })
      .toContain("平台契约");
    await userEvent.click(screen.getByRole("link", { name: "物料表" }));
    expect(openProject).toHaveBeenCalledWith(
      "project",
      root,
      {
        appId: "system-default",
        path: `${root}/.agents/skills/lowcode-production-form/references/materials.xlsx`,
        taskId: "original",
      },
      {},
    );
    await userEvent.click(screen.getByRole("link", { name: "平台契约" }));
    await expect
      .poll(() => client.readProjectTextFile.mock.calls.at(-1))
      .toEqual([
        "project",
        root,
        `${root}/.agents/skills/lowcode-production-form/references/platform-contract.md`,
        expect.objectContaining({ taskId: "original" }),
      ]);
    await expect
      .poll(() => screen.container.querySelector(".file-markdown")?.textContent)
      .toContain("已打开平台契约");
    await userEvent.click(screen.getByRole("link", { name: "返回技能" }));
    await expect
      .poll(() => screen.container.querySelector(".file-markdown")?.textContent)
      .toContain("生产级低代码表单配置");
    expect(client.readProjectTextFile).toHaveBeenLastCalledWith(
      "project",
      root,
      skillPath,
      expect.objectContaining({ taskId: "original" }),
    );
    await screen.unmount();
    cache.clear();
    localStorage.removeItem("codexly:workbench:markdown-preview:v1");
  });
});
