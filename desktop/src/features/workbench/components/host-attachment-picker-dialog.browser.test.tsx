import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import "../../../shared/styles/globals.css";
import "@codexly/ui/core/workbench.css";

import { i18n } from "@codexly/workbench/i18n";
import type { HostFileListing } from "../../../protocol/index.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { ComponentProps } from "react";
import { HostAttachmentPickerDialog } from "@codexly/ui/core/host-attachment-picker-dialog";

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
    const client: ComponentProps<typeof HostAttachmentPickerDialog>["client"] = {
      getProjectAttachmentUrl: vi.fn(),
      importHostAttachment: vi.fn(),
      listHostFiles: vi.fn(async () => listing),
    };
    await using screen = await render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <HostAttachmentPickerDialog
            t={i18n.getFixedT(null, "workbench")}
            onError={vi.fn()}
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

it("adds the selected host folder as one directory attachment", async () => {
  await i18n.changeLanguage("zh-CN");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const attachment = {
    id: "directory-ref",
    kind: "directory" as const,
    mediaType: "inode/directory",
    name: "Archive",
    size: 32,
  };
  const importHostAttachment = vi.fn(async () => ({ attachment }));
  const client: ComponentProps<typeof HostAttachmentPickerDialog>["client"] = {
    getProjectAttachmentUrl: vi.fn(),
    importHostAttachment,
    listHostFiles: vi.fn(async (_kind, path) =>
      path ? { ...listing, path, entries: [] } : listing,
    ),
  };
  const onAdd = vi.fn();
  await using screen = await render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <HostAttachmentPickerDialog
          t={i18n.getFixedT(null, "workbench")}
          onError={vi.fn()}
          client={client}
          kind="directory"
          onAdd={onAdd}
          onClose={() => undefined}
          projectId="project-a"
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.getByRole("treeitem", { name: "Archive" }).click();
  await screen.getByRole("button", { name: "添加文件夹" }).click();
  await expect.poll(() => onAdd.mock.calls[0]?.[0]).toMatchObject({ attachment, source: "host" });
  expect(importHostAttachment).toHaveBeenCalledWith(
    "project-a",
    "directory",
    "/Users/example/Downloads/Archive",
    expect.anything(),
  );
});

it("列表刷新后不能导入已消失的图片，重新选择后从共享客户端取得预览地址", async () => {
  await i18n.changeLanguage("zh-CN");
  const queryClient = new QueryClient();
  const image = {
    name: "example.png",
    path: "/Users/example/Downloads/example.png",
    type: "file" as const,
  };
  const images = { ...listing, entries: [image] };
  const attachment = {
    name: image.name,
    id: "photo",
    kind: "image" as const,
    mediaType: "image/png",
    size: 100,
  };
  const client = {
    listHostFiles: async () => images,
    importHostAttachment: vi.fn(async () => ({ attachment })),
    getProjectAttachmentUrl: (project: string, id: string) => "asset://" + project + "/" + id,
  };
  const onAdd = vi.fn();
  await using screen = await render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <HostAttachmentPickerDialog
          t={i18n.getFixedT(null, "workbench")}
          onError={vi.fn()}
          client={client}
          kind="image"
          projectId="sample"
          onClose={() => undefined}
          onAdd={onAdd}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const file = screen.getByRole("treeitem", { name: image.name });
  const add = screen.getByRole("button", { name: "添加所选文件" });
  await file.click();
  await expect.element(add).toBeEnabled();
  const key = ["host-files", "sample", "image", null, false];
  queryClient.setQueryData(key, { ...images, entries: [] });
  await expect.element(add).toBeDisabled();
  queryClient.setQueryData(key, images);
  await file.click();
  await add.click();
  await expect
    .poll(() => onAdd.mock.calls[0]?.[0])
    .toMatchObject({
      attachment: { ...attachment, detail: "auto" },
      previewUrl: "asset://sample/photo",
      source: "host",
    });
});
