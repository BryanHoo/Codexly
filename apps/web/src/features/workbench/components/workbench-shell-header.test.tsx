import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SplitPaneContext, SplitWorkspaceProvider } from "@codexly/ui/core/split-workspace";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { TaskInteractionContext } from "@codexly/workbench/views/task-interaction";
import { WorkbenchShellHeader } from "@codexly/workbench/views/workbench-shell-header";

const context = {
  inspectorOpen: false,
  sidebarOpen: false,
  projectOpenCapabilitiesQuery: {
    isPending: false,
    data: { apps: [{ id: "finder", kind: "file-manager", name: "Finder" }] },
  },
  projectOpenPending: false,
  t: (key: string) => key,
  title: "当前任务",
} as unknown as Parameters<typeof WorkbenchShellHeader>[0]["context"];

describe("任务标题栏的新建入口", () => {
  it("外部会话禁止从标题栏重命名，切换到可写任务后恢复", () => {
    const header = (taskId: string) =>
      /<button[^>]*id="workbench-task-title-rename"[^>]*>/u.exec(
        renderToStaticMarkup(
          <TooltipProvider>
            <TaskInteractionContext value={JSON.stringify(["project", "external"])}>
              <WorkbenchShellHeader
                board={false}
                scheduled={false}
                context={context}
                projectId="project"
                taskId={taskId}
                temporary={false}
              />
            </TaskInteractionContext>
          </TooltipProvider>,
        ),
      )?.[0];
    expect(header("external")).toContain(' disabled=""');
    expect(header("writable")).not.toContain(' disabled=""');
  });

  it.each([false, true])("分屏状态 %s 下只在单窗口显示布局入口，并放在快捷打开之前", (multiple) => {
    const current = { projectId: "current-project", taskId: "current-task" };
    const markup = renderToStaticMarkup(
      <SplitWorkspaceProvider current={current} routeKey="current" desktop>
        <TooltipProvider>
          <SplitPaneContext
            value={{
              pane: current,
              active: true,
              multiple,
              sidebarOpen: false,
              toggleSidebar: () => undefined,
            }}
          >
            <WorkbenchShellHeader
              board={false}
              context={context}
              projectId={current.projectId}
              scheduled={false}
              temporary={false}
            />
          </SplitPaneContext>
        </TooltipProvider>
      </SplitWorkspaceProvider>,
    );
    if (multiple) expect(markup).not.toContain('aria-label="split.chooseLayout"');
    else {
      expect(markup).toContain('aria-label="split.chooseLayout"');
      expect(markup.indexOf('aria-label="sidebar.newTask"')).toBeLessThan(
        markup.indexOf('aria-label="split.chooseLayout"'),
      );
      const quickOpen = markup.indexOf('data-slot="button-group"');
      expect(quickOpen).toBeGreaterThan(0);
      expect(markup.indexOf('aria-label="split.chooseLayout"')).toBeLessThan(quickOpen);
    }
  });

  it.each([false, true])("在分屏状态 %s 下常显同项目的新建按钮", (multiple) => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <SplitPaneContext
          value={{
            pane: { projectId: "current-project", taskId: "current-task" },
            active: true,
            multiple,
            sidebarOpen: false,
            toggleSidebar: () => undefined,
          }}
        >
          <WorkbenchShellHeader
            board={false}
            context={context}
            projectId="current-project"
            scheduled={false}
            taskId="current-task"
            temporary
          />
        </SplitPaneContext>
      </TooltipProvider>,
    );
    expect(markup).toContain('aria-label="sidebar.newTask"');
    expect(markup).toContain("lucide-plus");
    // 聊天与项目任务共用目录快捷入口，不能因临时作用域隐藏。
    expect(markup).toContain('data-slot="button-group"');
    expect(markup).toContain("Finder");
    expect(markup).toContain('aria-expanded="false" aria-label="shell.expandInspector"');
  });
});
