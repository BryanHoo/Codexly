import type { AcpConfigOption } from "@codexly/protocol";
import { PromptInput, PromptInputActionAddAttachments } from "@codexly/ui/agent/prompt-input";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";

it("仅按所选模型的明确否定隐藏附件入口", async () => {
  const onSelect = vi.fn();
  const view = (currentValue: string) => {
    const options: AcpConfigOption[] = [
      {
        id: "native-model",
        category: "model",
        name: "Model",
        type: "select",
        currentValue,
        options: [
          {
            group: "models",
            name: "Models",
            options: [
              { value: "unknown", name: "Unknown" },
              {
                value: "files",
                name: "Files",
                _meta: { "codexly.dev/attachmentCapabilities": { image: false } },
              },
              {
                value: "images",
                name: "Images",
                _meta: { "codexly.dev/attachmentCapabilities": { image: true, file: false } },
              },
              {
                value: "text",
                name: "Text",
                _meta: { "codexly.dev/attachmentCapabilities": { image: false, file: false } },
              },
            ],
          },
        ],
      },
    ];
    return (
      <PromptInput>
        <PromptInputActionAddAttachments
          acpConfigOptions={options}
          onSelectKind={onSelect}
          showDeploymentHost
        />
      </PromptInput>
    );
  };
  await using screen = await render(view("unknown"));
  const image = screen.getByRole("menuitem", { name: "agentComponents.addImage", exact: true });
  const file = screen.getByRole("menuitem", { name: "agentComponents.addFile", exact: true });
  await screen.getByRole("button", { name: "agentComponents.addImageOrFile", exact: true }).click();
  await expect.element(image.nth(0)).toBeVisible();
  await expect.element(image.nth(1)).toBeVisible();
  await expect.element(file.nth(0)).toBeVisible();

  await screen.rerender(view("files"));
  await expect.element(image.nth(0)).not.toBeInTheDocument();
  await file.nth(1).click();
  expect(onSelect).toHaveBeenCalledWith("file");

  await screen.rerender(view("images"));
  await screen.getByRole("button", { name: "agentComponents.addImage", exact: true }).click();
  await expect.element(image.nth(0)).toBeVisible();
  await expect.element(file.nth(0)).not.toBeInTheDocument();

  await screen.rerender(view("text"));
  await expect.element(image.nth(0)).not.toBeInTheDocument();
  await expect.element(file.nth(0)).not.toBeInTheDocument();
  await screen.getByRole("menuitem", { name: "agentComponents.addDirectory", exact: true }).click();
  expect(onSelect).toHaveBeenLastCalledWith("directory");

  await screen.rerender(view("missing"));
  await expect
    .element(screen.getByRole("button", { name: "agentComponents.addImageOrFile", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});
