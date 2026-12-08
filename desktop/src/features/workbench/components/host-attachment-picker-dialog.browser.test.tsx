import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";

import { i18n } from "../../../i18n/i18n.js";
import type { HostFileListing } from "../../../protocol/index.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { NativeHostAttachmentClient } from "../../projects/project-queries.js";
import { HostAttachmentPickerDialog } from "./host-attachment-picker-dialog.js";

const longName = `${"very-long-attachment-name-".repeat(16)}.zip`;
const longPath = `/Users/example/Downloads/${longName}`;
const modifiedAt = new Date(2025, 0, 2, 3, 4);
const listing: HostFileListing = {
  entries: [
    {
      modifiedAtMs: new Date(2025, 10, 12, 13, 14).getTime(),
      name: "Archive",
      path: "/Users/example/Downloads/Archive",
      type: "directory",
    },
    { modifiedAtMs: modifiedAt.getTime(), name: longName, path: longPath, type: "file" },
  ],
  parentPath: "/Users/example",
  path: "/Users/example/Downloads",
  roots: [{ name: "/", path: "/" }],
};

describe("HostAttachmentPickerDialog", () => {
  it("keeps action buttons inside the dialog for a long selected path", async () => {
    await i18n.changeLanguage("zh-CN");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const client: NativeHostAttachmentClient = {
      importHostAttachment: vi.fn(),
      listHostFiles: vi.fn(async () => listing),
    };
    await using screen = await render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <HostAttachmentPickerDialog
            client={client}
            kind="file"
            onAdd={() => undefined}
            onClose={() => undefined}
            projectId="project-a"
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const file = screen.getByRole("treeitem", { name: longName });
    await expect.element(file).toBeVisible();
    const time = file.getByText("2025-01-02 03:04", { exact: true });
    const folderTime = screen.getByText("2025-11-12 13:14", { exact: true });
    await expect.element(time).toBeVisible();
    await expect.element(time).toHaveAttribute("datetime", modifiedAt.toISOString());
    await expect.element(folderTime).toBeVisible();
    const fileTimeBounds = time.element().getBoundingClientRect();
    const folderTimeBounds = folderTime.element().getBoundingClientRect();
    expect(fileTimeBounds.left).toBeCloseTo(folderTimeBounds.left);
    expect(fileTimeBounds.right).toBeCloseTo(folderTimeBounds.right);
    await file.click();

    const dialog = screen.getByRole("dialog").element();
    const addButton = screen
      .getByRole("button", { name: /Add selected file|添加所选文件/u })
      .element();
    const selectedPath = document.querySelector<HTMLElement>('p[aria-live="polite"]');

    expect(selectedPath).not.toBeNull();
    expect(selectedPath?.getBoundingClientRect().width).toBeLessThanOrEqual(320);
    expect(addButton.getBoundingClientRect().right).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().right,
    );
    expect(addButton.scrollWidth).toBeLessThanOrEqual(addButton.clientWidth);
  });
});
