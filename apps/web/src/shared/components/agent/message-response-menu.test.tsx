import "../../../i18n/i18n.js";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageResponse } from "@codexly/workbench/views/message-response";
import { TimelineImageProvider } from "../../../features/workbench/components/timeline-image-provider.js";

const menuActions = vi.hoisted(() => new Map<string, () => void>());

vi.mock("@codexly/ui/core/context-menu", () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect: () => void }) => {
    const label = renderToStaticMarkup(<>{children}</>)
      .replace(/<[^>]*>/gu, "")
      .trim();
    menuActions.set(label, onSelect);
    return <div>{children}</div>;
  },
}));

afterEach(() => {
  menuActions.clear();
  vi.unstubAllGlobals();
});

describe("streaming message file reference menu", () => {
  it("Clipboard API 缺失时仍能复制绝对路径", () => {
    vi.stubGlobal("navigator", {});
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: vi.fn(),
    };
    const execCommand = vi.fn(() => true);
    vi.stubGlobal("document", {
      body: { append: vi.fn() },
      createElement: () => textarea,
      getSelection: () => null,
      activeElement: null,
      execCommand,
    });
    renderToStaticMarkup(
      <MessageResponse mode="streaming" onOpenFileReference={vi.fn()}>
        {"[main.ts](/workspace/src/main.ts:12)"}
      </MessageResponse>,
    );
    expect(() => menuActions.get("复制绝对路径")?.()).not.toThrow();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(textarea.value).toBe("/workspace/src/main.ts");
    expect(textarea.remove).toHaveBeenCalledOnce();
  });

  it.each([
    ["docs/tenant-users-v1.html", "/worktrees/task-a/docs/tenant-users-v1.html"],
    ["/workspace/src/main.ts:12", "/workspace/src/main.ts"],
  ])("按任务工作目录复制 %s 的绝对路径，不含行号", (href, expected) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderToStaticMarkup(
      <TimelineImageProvider projectId="project" rootPath="/worktrees/task-a">
        <MessageResponse mode="streaming" onOpenFileReference={vi.fn()}>
          {`[原型](${href})`}
        </MessageResponse>
      </TimelineImageProvider>,
    );

    expect([...menuActions.keys()]).toContain("复制绝对路径");
    menuActions.get("复制绝对路径")?.();
    expect(writeText).toHaveBeenCalledWith(expected);
  });

  it("opens the containing folder while preserving the file reference", () => {
    const onOpenFileReference = vi.fn();
    renderToStaticMarkup(
      <MessageResponse mode="streaming" onOpenFileReference={onOpenFileReference}>
        {"[main.ts](/workspace/src/main.ts:12)"}
      </MessageResponse>,
    );

    expect([...menuActions.keys()]).toEqual(
      expect.arrayContaining(["复制绝对路径", "打开所在文件夹", "在独立窗口打开"]),
    );
    menuActions.get("打开所在文件夹")?.();
    expect(onOpenFileReference).toHaveBeenCalledWith(
      { lineNumber: 12, path: "/workspace/src/main.ts" },
      "containing-folder",
    );
  });
});
