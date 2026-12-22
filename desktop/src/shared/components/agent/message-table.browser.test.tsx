import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { i18n } from "../../../i18n/i18n.js";
import { AppendOnlyTextBuffer } from "../../lib/append-only-text.js";
import { MessageResponse } from "./message-response.js";
import "@codexly/ui/agent/streaming-markdown.css";

const table = "| 用途 | 链接 |\n| :--- | ---: |\n| `a\\|b` | [示例](https://example.org) |";
const markdown = "前言\n\n" + table + "\n\n结尾";
const label = (key: string) => i18n.t("agentComponents." + key, { ns: "conversation" });

it.each(["static", "streaming", "quote"] as const)("复制 %s 表格时保留 Markdown 且不带相邻段落", async (mode) => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  try {
    await using screen = await render(mode !== "streaming"
      ? <MessageResponse mode="static">{mode === "quote" ? table.replace(/^/gm, "> ") : markdown}</MessageResponse>
      : <MessageResponse mode="streaming" textSource={new AppendOnlyTextBuffer(markdown).getSnapshot()} />);
    await screen.getByRole("button", { name: label("tableActions") }).click();
    await screen.getByRole("menuitem", { name: label("copyTableAsMarkdown") }).click();
    await expect.poll(() => write.mock.calls[0]?.[0]).toBe(table);
  } finally {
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
