import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useWorkbenchFileActions } from "@codexly/ui/core/use-workbench-file-actions";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

it("聊天定位文件使用原任务，项目树用选中的根，后台负责按平台选择目标", async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  function Workspace() {
    const actions = useWorkbenchFileActions({
      projectId: "project", taskId: "chat", temporary: false, store: null,
      client: { searchProjectFiles: vi.fn() }, openInspectorDocument: vi.fn(),
      openPopup: vi.fn(), open, onError: vi.fn(),
      workspacePath: "/task", selectedRootPath: "/selected",
      apps: [{ id: "finder", name: "Finder", kind: "file-manager" }],
    });
    return <>
      <button onClick={() => {actions.openMessageFileReference({ path: "src/missing.ts", lineNumber: 1 }, "containing-folder");}}>定位引用</button>
      <button onClick={() => {actions.openProjectPath("finder", "src/missing.ts");}}>定位项目文件</button>
    </>;
  }
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><Workspace /></QueryClientProvider>);
  await screen.getByRole("button", {name:"定位引用"}).click();
  await expect.poll(() => open.mock.calls).toEqual([["/task",{appId:"finder",path:"src/missing.ts",taskId:"chat"}]]);
  await screen.getByRole("button", {name:"定位项目文件"}).click();
  await expect.poll(() => open.mock.calls[1]).toEqual(["/selected",{appId:"finder",path:"src/missing.ts"}]);
});
