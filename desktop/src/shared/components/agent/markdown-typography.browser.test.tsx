import { describe, expect, it } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import "../../styles/globals.css";
import { MessageResponse } from "./message-response.js";
import { markdownTypographyClassName } from "./markdown-typography.js";

describe("shared timeline and task window typography", () => {
  it.each(["static", "streaming"] as const)("uses only checkboxes for task items in %s mode", async (mode) => {
    await using screen = await render(
      <MessageResponse mode={mode}>{"- 普通项\n- [x] 已完成\n- [ ] 待处理"}</MessageResponse>,
    );
    await expect.poll(() => screen.container.querySelectorAll('input[type="checkbox"]').length).toBe(2);
    const markers = Array.from(screen.container.querySelectorAll("li"), (item) => getComputedStyle(item).listStyleType);
    expect(markers).toEqual(["disc", "none", "none"]);
  });

  it("keeps streamed and completed text aligned with the conversation column", async () => {
    const text = "使用 macOS 快捷键切换桌面并恢复粘贴焦点。".repeat(4);
    await using screen = await render(
      <div className={markdownTypographyClassName} style={{ fontSize: 14 }}>
        <p>{text}</p>
        <div data-streaming-markdown-preview="">{text}</div>
      </div>,
    );
    const column = screen.container.firstElementChild as HTMLElement;
    for (const width of [732, 320]) {
      column.style.width = `${width}px`;
      for (const block of column.children) {
        expect(block.getBoundingClientRect().right).toBe(column.getBoundingClientRect().right);
        expect(block.scrollWidth).toBeLessThanOrEqual(width);
      }
    }
  });

  it("keeps headings, quotes, code and oversized images within their layout", async () => {
    await using screen = await render(
      <div className={markdownTypographyClassName} style={{ width: 160 }}>
        <h1>Title</h1>
        <h2>Section</h2>
        <h3>Detail</h3>
        <blockquote>Quoted reply</blockquote>
        <code>Inline code</code>
        <img alt="Attachment" width={800} height={400} />
        <pre>{"x".repeat(200)}</pre>
        <p>Last paragraph</p>
      </div>,
    );
    const root = screen.container.firstElementChild!;
    const style = (selector: string) => getComputedStyle(root.querySelector(selector)!);
    expect(getComputedStyle(root).overflowWrap).toBe("break-word");
    expect(style("h1").fontSize).toBe("20px");
    expect(style("h2").fontSize).toBe("18px");
    for (const heading of ["h1", "h2", "h3"]) {
      expect(style(heading).fontWeight).toBe("650");
    }
    expect(style("blockquote").borderLeftWidth).toBe("2px");
    expect(style("blockquote").paddingLeft).toBe("12px");
    expect(style("code").fontSize).toBe("13px");
    expect(style("img").display).toBe("block");
    expect(style("img").objectFit).toBe("contain");
    expect(root.querySelector("img")!.getBoundingClientRect().width).toBeLessThanOrEqual(160);
    expect(style("pre").overflowX).toBe("auto");
    expect(root.querySelector("pre")!.scrollWidth).toBeGreaterThan(160);
    expect(style("h1").marginTop).toBe("0px");
    expect(style("p").marginBottom).toBe("0px");
  });
});
