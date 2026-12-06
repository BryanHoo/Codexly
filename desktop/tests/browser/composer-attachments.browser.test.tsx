import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";

import { ComposerAttachments as WebAttachments } from "../../../apps/web/src/features/workbench/components/workbench-composer-toolbar.js";
import { changeAppLanguage as changeWebLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { PromptInput as WebPromptInput } from "../../../apps/web/src/shared/components/agent/prompt-input.js";
import { ComposerAttachments as DesktopAttachments } from "../../src/features/workbench/components/workbench-composer-toolbar.js";
import { changeAppLanguage as changeDesktopLanguage } from "../../src/i18n/i18n.js";
import { PromptInput as DesktopPromptInput } from "../../src/shared/components/agent/prompt-input.js";
import "../../src/shared/styles/globals.css";

it.each([
  ["web", WebPromptInput, WebAttachments, 360],
  ["desktop", DesktopPromptInput, DesktopAttachments, 1024],
] as const)(
  "previews draft images and text in the %s composer",
  async (_, PromptInput, Attachments, width) => {
    await Promise.all([changeWebLanguage("zh-CN"), changeDesktopLanguage("zh-CN")]);
    await page.viewport(width, 800);
    const submit = vi.fn();
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <PromptInput fileAccept="" imageAccept=".png" multiple onSubmit={submit}>
          <Attachments projectId="project-1" />
        </PromptInput>
      </QueryClientProvider>,
    );
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(
        [
          Uint8Array.from(
            atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=",
            ),
            (byte) => byte.charCodeAt(0),
          ),
        ],
        "draft.png",
        { type: "image/png" },
      ),
    );
    transfer.items.add(new File(["草稿文件的正文"], "notes.txt", { type: "text/plain" }));
    const picker = screen.container.querySelector<HTMLInputElement>(
      '[data-prompt-input-picker="file"]',
    )!;
    picker.files = transfer.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));

    await expect.element(screen.getByText("draft.png", { exact: true })).toBeVisible();
    const imageTrigger = screen.getByRole("button", { name: "查看图片 draft.png" });
    await expect.element(imageTrigger, { timeout: 2000 }).toBeVisible();
    await imageTrigger.click();
    const imageDialog = page.getByRole("dialog", { name: "draft.png" });
    await expect.element(imageDialog.getByRole("img", { name: "draft.png" })).toBeVisible();
    await imageDialog.getByRole("button", { name: "关闭图片预览" }).click();
    await expect.element(imageTrigger).toHaveFocus();

    await screen.getByRole("button", { name: "打开附件 notes.txt" }).click();
    const textDialog = page.getByRole("dialog", { name: "notes.txt" });
    await expect.element(textDialog.getByText("草稿文件的正文")).toBeVisible();
    await textDialog.getByRole("button", { name: "关闭源文件" }).click();
    await screen.getByRole("button", { name: "移除 notes.txt" }).click();
    await expect.element(screen.getByText("notes.txt", { exact: true })).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  },
);
