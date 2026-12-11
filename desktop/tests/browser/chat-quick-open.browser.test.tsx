import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { ContextMenu, ContextMenuTrigger } from "@codexly/ui/core/context-menu";
import { DropdownMenu, DropdownMenuTrigger } from "@codexly/ui/core/dropdown-menu";
import { WorkbenchShellHeader as WebHeader } from "../../../apps/web/src/features/workbench/components/workbench-shell-header.js";
import {
  ProjectOpenContextMenuItems as WebContext,
  ProjectOpenDropdownMenuItems as WebDropdown,
} from "../../../apps/web/src/features/workbench/components/project-open-menu.js";
import { WorkbenchShellHeader as DesktopHeader } from "../../src/features/workbench/components/workbench-shell-header.js";
import {
  ProjectOpenContextMenuItems as DesktopContext,
  ProjectOpenDropdownMenuItems as DesktopDropdown,
} from "../../src/features/workbench/components/project-open-menu.js";
import "../../src/shared/styles/globals.css";
import "../../../apps/web/src/shared/styles/globals.css";

const iconDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe.each(["web", "desktop"] as const)("%s 聊天快捷打开", (platform) => {
  it.each(platform === "web" ? [1280] : [360, 1280])("在 %s px 显示入口并执行默认应用和菜单选择", async (width) => {
    await page.viewport(width, 900);
    const mutateAsync = vi.fn(() => Promise.resolve());
    const context = {
      inspectorOpen: false, sidebarOpen: false, title: "聊天",
      globalSettings: { defaultOpenAppId: "visual-studio-code" },
      projectOpenCapabilitiesQuery: { isPending: false, data: { apps: [
        { id: "visual-studio-code", kind: "editor", name: "Visual Studio Code", iconDataUrl },
        { id: "finder", kind: "file-manager", name: "Finder", iconDataUrl },
      ] } },
      projectPathOpenMutation: { isPending: false, reset: vi.fn(), mutateAsync },
      projectPathOpenLockRef: { current: { run: (action: () => Promise<unknown>) => action() } },
      t: (key: string) => key,
    };
    await using screen = await render(<TooltipProvider>{platform === "web" ? (
      <WebHeader board={false} scheduled={false} temporary projectId="temporary" taskId="chat-a" context={context as unknown as Parameters<typeof WebHeader>[0]["context"]} />
    ) : (
      <DesktopHeader utilityView={false} temporary taskWriteBlocked={false} viewTitle="聊天" projectId="temporary" taskId="chat-a" context={context as unknown as Parameters<typeof DesktopHeader>[0]["context"]} />
    )}</TooltipProvider>);
    const open = screen.getByRole("button", { name: /Visual Studio Code/u });
    await expect.element(open).toBeVisible();
    const label = open.getByText("VS Code", { exact: true }).element();
    expect(getComputedStyle(label).display === "none").toBe(width < 640);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    await expect.element(open.getByAltText("")).toHaveAttribute("src", iconDataUrl);
    await open.click();
    expect(mutateAsync).toHaveBeenLastCalledWith({ appId: "visual-studio-code", path: undefined });
    await screen.getByRole("button", { name: /选择打开方式|Choose how to open/u }).click();
    const finder = page.getByRole("menuitem", { name: "Finder", exact: true });
    await expect.element(finder.getByAltText("")).toHaveAttribute("src", iconDataUrl);
    await finder.click();
    expect(mutateAsync).toHaveBeenLastCalledWith({ appId: "finder", path: undefined });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await screen.unmount();
  });
});

describe.each([
  ["web", WebContext, WebDropdown],
  ["desktop", DesktopContext, DesktopDropdown],
] as const)("%s 文件快捷打开", (_platform, ContextItems, DropdownItems) => {
  it.each(["context", "dropdown"] as const)("在 %s 子菜单中显示应用图标", async (entry) => {
    const onSelect = vi.fn();
    const props = {
      apps: [{ id: "zed", kind: "editor", name: "Zed", iconDataUrl }] as const,
      isPending: false,
      onReference: vi.fn(),
      onSelect,
      target: {
        absolutePath: "/project/README.md",
        path: "README.md",
        relativePath: "README.md",
        type: "file" as const,
      },
    };
    await using screen = await render(
      entry === "context" ? (
        <ContextMenu>
          <ContextMenuTrigger asChild><button type="button">文件菜单</button></ContextMenuTrigger>
          <ContextItems {...props} />
        </ContextMenu>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><button type="button">文件菜单</button></DropdownMenuTrigger>
          <DropdownItems {...props} />
        </DropdownMenu>
      ),
    );
    const trigger = screen.getByRole("button", { name: "文件菜单" });
    await trigger.click({ button: entry === "context" ? "right" : "left" });
    await page.getByRole("menuitem", { name: /^(打开|Open)$/u }).hover();
    const app = page.getByRole("menuitem", { name: "Zed", exact: true });
    await expect.element(app.getByAltText("")).toHaveAttribute("src", iconDataUrl);
    await app.click();
    expect(onSelect).toHaveBeenCalledWith("zed", "README.md");
    await screen.unmount();
  });
});
