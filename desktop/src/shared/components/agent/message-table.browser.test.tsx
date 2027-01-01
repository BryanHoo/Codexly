import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { i18n } from "@codexly/workbench/i18n";
import { AppendOnlyTextBuffer } from "../../lib/append-only-text.js";
import { MessageResponse } from "@codexly/workbench/views/message-response";
import "@codexly/ui/agent/streaming-markdown.css";

const table = "| 用途 | 链接 |\n| :--- | ---: |\n| `a\\|b` | [示例](https://example.org) |";
const markdown = "前言\n\n" + table + "\n\n结尾";
const label = (key: string) => i18n.t("agentComponents." + key, { ns: "conversation" });

it.each(["static", "streaming", "quote"] as const)("复制 %s 表格时保留 Markdown 且不带相邻段落", async (mode) => {
  const copied = vi.fn<(text: string) => void>();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementation((text) => {
    copied(text);
    return Promise.resolve();
  });
  // Windows WebKit 通过选区复制，读取实际选中的文本以覆盖共享剪贴板的兼容路径。
  const copySelection = vi.spyOn(document, "execCommand").mockImplementation((command) => {
    const field = document.activeElement;
    if (command !== "copy" || !(field instanceof HTMLTextAreaElement)) return false;
    copied(field.value.slice(field.selectionStart, field.selectionEnd));
    return true;
  });
  try {
    await using screen = await render(mode !== "streaming"
      ? <MessageResponse mode="static">{mode === "quote" ? table.replace(/^/gm, "> ") : markdown}</MessageResponse>
      : <MessageResponse mode="streaming" textSource={new AppendOnlyTextBuffer(markdown).getSnapshot()} />);
    await screen.getByRole("button", { name: label("tableActions") }).click();
    await screen.getByRole("menuitem", { name: label("copyTableAsMarkdown") }).click();
    await expect.poll(() => copied.mock.calls).toEqual([[table]]);
  } finally {
    copySelection.mockRestore();
    write.mockRestore();
  }
});

it("仅展开表格，恢复后宽度与正文一致", async () => {
  await using screen = await render(
    <div data-slot="message-scroller-viewport" style={{ width: 700 }}>
      <div style={{ width: 400, margin: "auto" }}><MessageResponse mode="static">{markdown}</MessageResponse></div>
    </div>,
  );
  const width = () => screen.getByRole("table").element().getBoundingClientRect().width;
  const initial = width();
  const actions = screen.getByRole("button", { name: label("tableActions") });
  await actions.click();
  await screen.getByRole("menuitem", { name: label("maximizeTableWidth") }).click();
  await expect.poll(width).toBeGreaterThan(initial);
  expect(screen.getByText("前言").element().getBoundingClientRect().width).toBe(400);
  await actions.click();
  await screen.getByRole("menuitem", { name: label("restoreTableWidth") }).click();
  await expect.poll(width).toBe(initial);
});
