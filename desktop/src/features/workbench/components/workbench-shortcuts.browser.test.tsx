import { SidebarFooter } from "@codexly/ui/core/sidebar-footer";
import { sidebarFooterChinese } from "@codexly/frontend-core/sidebar-footer-labels";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";

import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { KeyboardShortcutsDialog } from "@codexly/workbench/views/keyboard-shortcuts-dialog";
import { WorkbenchShortcuts } from "@codexly/workbench/views/workbench-shortcuts";
import "../../../shared/styles/globals.css";

function shortcutEvent(key: string, extra: KeyboardEventInit = {}) {
  const mac = /mac/i.test(navigator.platform);
  return new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ctrlKey: !mac,
    key,
    metaKey: mac,
    ...extra,
  });
}

describe("WorkbenchShortcuts", () => {
  it("runs common actions once and ignores shortcuts while a modal is open", async () => {
    const onNewTask = vi.fn();
    const onToggleSidebar = vi.fn();
    await using screen = await render(
      <WorkbenchShortcuts
        onNewTask={onNewTask}
        onOpenSettings={vi.fn()}
        onSearchTasks={vi.fn()}
        onShowShortcuts={vi.fn()}
        onToggleInspector={vi.fn()}
        onToggleSidebar={onToggleSidebar}
      />,
    );

    document.dispatchEvent(shortcutEvent("n"));
    document.dispatchEvent(shortcutEvent("b", { repeat: true }));
    expect(onNewTask).toHaveBeenCalledOnce();
    expect(onToggleSidebar).not.toHaveBeenCalled();

    const notification = document.createElement("div");
    notification.setAttribute("role", "dialog");
    notification.setAttribute("data-toast", "");
    notification.setAttribute("aria-modal", "false");
    notification.textContent = "Agent 已就绪";
    document.body.append(notification);
    try {
      document.dispatchEvent(shortcutEvent("n"));
      expect(onNewTask).toHaveBeenCalledTimes(2);
    } finally {
      notification.remove();
    }

    const modal = document.createElement("dialog");
    modal.open = true;
    document.body.append(modal);
    document.dispatchEvent(shortcutEvent("n"));
    expect(onNewTask).toHaveBeenCalledTimes(2);
    modal.remove();
    await screen.unmount();
  });
});

describe("KeyboardShortcutsDialog", () => {
  it("shows every shortcut using platform-native key labels", async () => {
    await i18n.changeLanguage("zh-CN");

    function Harness() {
      const [open, setOpen] = useState(true);
      return <KeyboardShortcutsDialog onOpenChange={setOpen} open={open} />;
    }

    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <Harness />
        </TooltipProvider>
      </I18nextProvider>,
    );

    await expect.element(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
    await expect.element(screen.getByText("新建任务")).toBeVisible();
    await expect.element(screen.getByText("显示或隐藏终端")).toBeVisible();
    await expect.element(screen.getByText("保存文件", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("向右分屏", { exact: true })).toBeVisible();
    expect(screen.getByRole("listitem").all()).toHaveLength(17);
    await page.viewport(600, 500);
    const scroll = document.querySelector('[data-shortcuts-scroll]')!;
    expect(getComputedStyle(scroll).overflowY).toBe("auto");
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    scroll.scrollTop = scroll.scrollHeight;
    expect(scroll.scrollTop).toBeGreaterThan(0);
    await page.screenshot({ path: "../../../../test-results/keyboard-shortcuts-dialog.png" });
    await page.viewport(1_440, 900);
  });
});

describe("帮助菜单尺寸", () => {
  it("按文字收缩，并让较长的英文标签自然扩展", async () => {
    const widths: number[] = [];
    for (const shortcuts of ["键盘快捷键", "Keyboard shortcuts"]) {
      await using screen = await render(
        <TooltipProvider>
          <SidebarFooter
            labels={{ ...sidebarFooterChinese, shortcuts }}
            version="test"
            onSettings={vi.fn()}
            onAbout={vi.fn()}
            onShortcuts={vi.fn()}
          />
        </TooltipProvider>,
      );
      await screen.getByRole("button", { name: "帮助", exact: true }).click();
      const menu = document.querySelector(
        '[data-radix-popper-content-wrapper] [aria-label="帮助"]',
      )!;
      const width = menu.getBoundingClientRect().width;
      expect(width).toBeGreaterThan(80);
      expect(width).toBeLessThan(224);
      expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
      widths.push(width);
      await screen.unmount();
    }
    expect(widths[1]).toBeGreaterThan(widths[0]!);
  });
});
