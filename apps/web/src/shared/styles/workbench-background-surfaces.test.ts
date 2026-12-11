import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const workbenchCss = readFileSync(new URL("./workbench.css", import.meta.url), "utf8");
const desktopWorkbenchCss = readFileSync(
  new URL("../../../../../desktop/src/shared/styles/workbench.css", import.meta.url),
  "utf8",
);
const themeCss = readFileSync(
  new URL("../../../../../packages/ui/src/core/theme-tokens.css", import.meta.url),
  "utf8",
);
const sidebarCss = readFileSync(
  new URL("../../../../../packages/ui/src/core/sidebar.css", import.meta.url),
  "utf8",
);
const codeCommentsSource = readFileSync(
  new URL("../components/agent/code-comments.tsx", import.meta.url),
  "utf8",
);
const promptControlsSource = readFileSync(
  new URL("../../../../../packages/ui/src/agent/prompt-input-controls.tsx", import.meta.url),
  "utf8",
);

describe("工作台背景浮层", () => {
  it("左栏在明暗与壁纸模式下均与中栏形成明确表面阶差并使用品牌柔蓝激活卡", () => {
    expect(themeCss).toContain("--ui-color-sidebar: light-dark(#f5f6f8, #1d2128);");
    expect(themeCss).toContain("--ui-color-sidebar-active: light-dark(#e4f0ff, #2e3e54);");
    expect(themeCss).toContain(
      "--ui-color-sidebar-active-border: light-dark(rgb(0 106 255 / 0.24), rgb(117 172 245 / 0.3));",
    );
    expect(themeCss).toContain(
      "--ui-color-sidebar-wallpaper: light-dark(rgb(17 24 39 / 0.045), rgb(0 0 0 / 0.2));",
    );
    expect(sidebarCss).toContain(
      '.workbench-sidebar [data-sidebar-task-row][data-status="active"]',
    );
    expect(sidebarCss).toContain('.workbench-sidebar > nav a[data-status="active"]');
    expect(sidebarCss).toContain("background-color: var(--ui-color-sidebar-active);");
    expect(sidebarCss).toContain("inset 0 0 0 1px var(--ui-color-sidebar-active-border)");
    for (const css of [workbenchCss, desktopWorkbenchCss]) {
      expect(css).toContain("--ui-color-sidebar: var(--ui-color-sidebar-wallpaper);");
      expect(css).toMatch(
        /@media \(max-width: 760px\)[\s\S]*body:has\(\.workbench-background\[data-has-image="true"\]\) \.workbench-sidebar\s*\{\s*--ui-color-sidebar:\s*var\(--ui-color-floating-surface\);/u,
      );
    }
  });

  it("根据背景亮度同步切换完整前景色方案", () => {
    expect(themeCss).toMatch(
      /data-background-tone="light"[^}]*\{[^}]*color-scheme:\s*light;[^}]*--ui-color-text:\s*#111111;[^}]*--ui-color-text-muted:[^}]*--ui-color-text-subtle:[^}]*--ui-color-wallpaper-overlay:\s*#ffffff;/u,
    );
    expect(themeCss).toMatch(
      /data-background-tone="dark"[^}]*\{[^}]*color-scheme:\s*dark;[^}]*--ui-color-text:\s*#c8cdd5;[^}]*--ui-color-text-muted:[^}]*--ui-color-text-subtle:[^}]*--ui-color-wallpaper-overlay:\s*#282c34;/u,
    );
  });

  it("在背景图片加载后将浮层表面统一为 95% 不透明", () => {
    expect(workbenchCss).toMatch(
      /--ui-color-floating-surface:\s*color-mix\(\s*in oklab,\s*var\(--ui-color-wallpaper-overlay\) 95%,\s*transparent\s*\);/u,
    );
    expect(workbenchCss).toContain("--ui-color-dialog: var(--ui-color-floating-surface);");
    expect(workbenchCss).toContain('[data-slot="dialog-content"]');
    expect(workbenchCss).toContain('[data-slot="drawer-popup"]');
    expect(workbenchCss).toContain('[data-slot="tooltip-content"]');
    expect(workbenchCss).toContain('[data-slot="dropdown-menu-content"]');
    expect(workbenchCss).toContain('[data-slot="context-menu-content"]');
    expect(workbenchCss).toContain('[data-slot="select-content"]');
    expect(workbenchCss).toContain("[data-toast]");
    expect(workbenchCss).toContain(".workbench-pet-bubble-button");
    expect(workbenchCss).toContain("background: var(--ui-color-floating-surface) !important;");
    expect(codeCommentsSource).toContain("data-floating-surface");
    expect(promptControlsSource).toContain("data-floating-surface");
  });
});
