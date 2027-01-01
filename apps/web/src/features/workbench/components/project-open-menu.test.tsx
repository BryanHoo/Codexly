import "@codexly/workbench/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ContextMenu } from "../../../shared/components/core/context-menu.js";
import { DropdownMenu } from "../../../shared/components/core/dropdown-menu.js";
import {
  getProjectFileManagerApp,
  getProjectOpenAppsForTarget,
  getProjectTargetAbsolutePath,
  ProjectQuickOpenMenu,
  ProjectOpenContextMenuItems,
  ProjectOpenDropdownMenuItems,
} from "@codexly/workbench/views/project-open-menu";
import {
  ProjectFileDeleteDialog,
  ProjectFileRenameDialog,
} from "@codexly/workbench/views/project-file-mutation-dialog";

describe("getProjectFileManagerApp", () => {
  it("selects only the system file manager for direct folder opening", () => {
    const apps = [
      { id: "visual-studio-code", kind: "editor", name: "Visual Studio Code" },
      { id: "finder", kind: "file-manager", name: "Finder" },
      { id: "terminal", kind: "terminal", name: "Terminal" },
    ] as const;

    expect(getProjectFileManagerApp(apps)?.id).toBe("finder");
    expect(getProjectFileManagerApp(apps.filter((app) => app.kind !== "file-manager"))).toBe(
      undefined,
    );
  });
});

describe("getProjectTargetAbsolutePath", () => {
  it("保留 POSIX 根目录末尾反斜杠并识别 Windows 混合分隔符", () => {
    expect(getProjectTargetAbsolutePath("/srv/project\\", "a.txt")).toBe("/srv/project\\/a.txt");
    expect(getProjectTargetAbsolutePath("C:\\work/project", "docs/a.txt")).toBe(
      "C:\\work/project\\docs\\a.txt",
    );
  });
  it("joins project-relative targets into native absolute paths", () => {
    expect(getProjectTargetAbsolutePath("/workspace/Codexly", "docs/guide.md")).toBe(
      "/workspace/Codexly/docs/guide.md",
    );
    expect(getProjectTargetAbsolutePath("C:\\workspace\\Codexly", "docs/guide.md")).toBe(
      "C:\\workspace\\Codexly\\docs\\guide.md",
    );
  });
});

describe("ProjectQuickOpenMenu", () => {
  it("在顶部默认应用按钮中显示宿主图标", () => {
    const iconDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const app = { id: "finder", kind: "file-manager", name: "Finder", iconDataUrl } as const;
    const markup = renderToStaticMarkup(
      <ProjectQuickOpenMenu
        apps={[app]}
        isDetecting={false}
        isPending={false}
        onSelect={vi.fn()}
      />,
    );

    expect(markup).toContain(`src="${iconDataUrl}"`);
  });

  it("显式隐藏顶部快捷打开", () => {
    const markup = renderToStaticMarkup(
      <ProjectQuickOpenMenu
        apps={[{ id: "finder", kind: "file-manager", name: "Finder" }]}
        hidden
        isDetecting={false}
        isPending={false}
        onSelect={vi.fn()}
      />,
    );

    expect(markup).toBe("");
  });

  it("没有宿主应用能力时隐藏顶部快捷打开", () => {
    const markup = renderToStaticMarkup(
      <ProjectQuickOpenMenu apps={[]} isDetecting={false} isPending={false} onSelect={vi.fn()} />,
    );

    expect(markup).toBe("");
  });
});

describe("ProjectOpenContextMenuItems", () => {
  it("没有宿主应用能力时隐藏打开应用子菜单", () => {
    const markup = renderToStaticMarkup(
      <ContextMenu open>
        <ProjectOpenContextMenuItems
          apps={[]}
          isPending={false}
          onOpenInNewWindow={vi.fn()}
          onReference={vi.fn()}
          onSelect={vi.fn()}
          target={{
            absolutePath: "/workspace/Codexly/README.md",
            path: "README.md",
            relativePath: "README.md",
            type: "file",
          }}
        />
      </ContextMenu>,
    );

    expect(markup).not.toContain('data-slot="context-menu-sub-trigger"');
    expect(markup).toContain("在独立窗口打开");
  });

  it("renders copy, open, and reference commands as one target menu", () => {
    const markup = renderToStaticMarkup(
      <ContextMenu open>
        <ProjectOpenContextMenuItems
          apps={[
            { id: "zed", kind: "editor", name: "Zed" },
            { id: "finder", kind: "file-manager", name: "Finder" },
          ]}
          isPending={false}
          onDelete={vi.fn()}
          onOpenInNewWindow={vi.fn()}
          onReference={vi.fn()}
          onRename={vi.fn()}
          onSelect={vi.fn()}
          target={{
            absolutePath: "/workspace/Codexly/README.md",
            path: "README.md",
            relativePath: "README.md",
            reference: {
              name: "README.md",
              path: "README.md",
              rootId: "root-codexly",
              rootPath: "/workspace/Codexly",
            },
            type: "file",
          }}
        />
      </ContextMenu>,
    );

    expect(markup).toContain('data-slot="context-menu-content"');
    expect(markup).toContain("复制名称");
    expect(markup).toContain("复制相对路径");
    expect(markup).toContain("复制绝对路径");
    expect(markup).not.toContain(">复制路径<");
    expect(markup).toContain("打开");
    expect(markup).toContain("在独立窗口打开");
    expect(markup).toContain("引用");
    expect(markup).toContain("重命名");
    expect(markup).toContain("删除");
    expect(markup.match(/data-slot="context-menu-sub-trigger"/gu)).toHaveLength(1);
    expect(markup.match(/data-slot="context-menu-item"/gu)).toHaveLength(7);
    expect(markup).not.toContain("menuitemradio");
    expect(markup).not.toContain("aria-checked");
  });

  it("renders a browser download link for LAN project files", () => {
    const markup = renderToStaticMarkup(
      <ContextMenu open>
        <ProjectOpenContextMenuItems
          apps={[]}
          download={{
            name: "README.md",
            url: "/v1/projects/codexly/files/download?path=README.md",
          }}
          isPending={false}
          onReference={vi.fn()}
          onSelect={vi.fn()}
          target={{
            absolutePath: "/workspace/Codexly/README.md",
            path: "README.md",
            relativePath: "README.md",
            type: "file",
          }}
        />
      </ContextMenu>,
    );

    expect(markup).toContain("下载文件");
    expect(markup).toContain('download="README.md"');
    expect(markup).toContain('href="/v1/projects/codexly/files/download?path=README.md"');
  });

  it("removes the reference command for directory targets", () => {
    const markup = renderToStaticMarkup(
      <ContextMenu open>
        <ProjectOpenContextMenuItems
          apps={[{ id: "zed", kind: "editor", name: "Zed" }]}
          isPending={false}
          onDelete={vi.fn()}
          onOpenInNewWindow={vi.fn()}
          onReference={vi.fn()}
          onRename={vi.fn()}
          onSelect={vi.fn()}
          target={{
            absolutePath: "/workspace/Codexly/src",
            path: "src",
            relativePath: "src",
            type: "directory",
          }}
        />
      </ContextMenu>,
    );

    expect(markup).not.toContain("引用");
    expect(markup).not.toContain("在独立窗口打开");
    expect(markup).toContain("重命名");
    expect(markup).toContain("删除");
    expect(markup.match(/data-slot="context-menu-item"/gu)).toHaveLength(5);
  });

  it("warns that rename and delete confirmations change files on disk", () => {
    const renameMarkup = renderToStaticMarkup(
      <ProjectFileRenameDialog
        initialName="package.json"
        isPending={false}
        onClose={vi.fn()}
        onRename={vi.fn()}
        targetType="file"
      />,
    );
    const deleteMarkup = renderToStaticMarkup(
      <ProjectFileDeleteDialog
        isPending={false}
        name="docs"
        onClose={vi.fn()}
        onDelete={vi.fn()}
        targetType="directory"
      />,
    );

    expect(renameMarkup).toContain("将更改磁盘上的文件名称");
    expect(deleteMarkup).toContain("将删除磁盘上的目录及其内容");
  });

  it("offers the system default application only for file targets", () => {
    const apps = [
      { id: "zed", kind: "editor", name: "Zed" },
      { id: "system-default", kind: "system-default", name: "__SYSTEM_DEFAULT__" },
      { id: "finder", kind: "file-manager", name: "Finder" },
    ] as const;

    expect(getProjectOpenAppsForTarget(apps, "directory").map((app) => app.id)).toEqual([
      "zed",
      "finder",
    ]);
    expect(getProjectOpenAppsForTarget(apps, "file").map((app) => app.id)).toEqual([
      "zed",
      "system-default",
      "finder",
    ]);
  });
});

describe("ProjectOpenDropdownMenuItems", () => {
  it("keeps the standalone-window command in the file row actions menu", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu open>
        <ProjectOpenDropdownMenuItems
          apps={[{ id: "zed", kind: "editor", name: "Zed" }]}
          download={{
            name: "README.md",
            url: "/v1/projects/codexly/files/download?path=README.md",
          }}
          isPending={false}
          onDelete={vi.fn()}
          onOpenInNewWindow={vi.fn()}
          onReference={vi.fn()}
          onRename={vi.fn()}
          onSelect={vi.fn()}
          target={{
            absolutePath: "/workspace/Codexly/README.md",
            path: "README.md",
            relativePath: "README.md",
            reference: {
              name: "README.md",
              path: "README.md",
              rootId: "root-codexly",
              rootPath: "/workspace/Codexly",
            },
            type: "file",
          }}
        />
      </DropdownMenu>,
    );

    expect(markup).toContain('data-slot="dropdown-menu-content"');
    expect(markup).toContain("在独立窗口打开");
    expect(markup).toContain("下载文件");
    expect(markup).toContain('download="README.md"');
  });
});
