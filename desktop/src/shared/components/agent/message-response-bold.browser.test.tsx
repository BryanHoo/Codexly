import { describe, expect, it } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { AppendOnlyTextBuffer } from "../../lib/append-only-text.js";
import { MessageResponse } from "@codexly/workbench/views/message-response";

const source = "- **持续对话： **使用 `query()` 配合 [Streaming Input](https://example.com)\n- **精确恢复：**记录原生 `sessionId`";

describe("MessageResponse bold boundaries", () => {
  it.each(["static", "streaming"] as const)("renders Chinese labels in %s mode", async (mode) => {
    await using screen = await render(<MessageResponse mode={mode}>{source}</MessageResponse>);
    // 共享修复将紧邻中文的标点移到粗体外，正文与标点仍完整保留。
    await expect.poll(() => Array.from(screen.container.querySelectorAll('[data-streamdown="strong"]'), (node) => node.textContent)).toEqual(["持续对话：", "精确恢复"]);
    expect(screen.container.textContent).toContain("精确恢复：记录原生");
    expect(screen.container.textContent).not.toContain("**");
    expect(screen.container.querySelector("code")?.textContent).toBe("query()");
    // 来源按钮沿用原始 Markdown 标签，域名不再拼入可访问名称。
    await screen.getByRole("button", { name: "Streaming Input", exact: true }).click();
    await expect.element(screen.getByRole("link")).toHaveAttribute("href", "https://example.com/");
  });

  it("repairs labels arriving across streaming snapshots", async () => {
    const buffer = new AppendOnlyTextBuffer("- **持续对话：");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    for (const chunk of [" ", "*", "*", "使用 `query()`"]) {
      buffer.append(chunk);
      await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    }
    expect(screen.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("持续对话：");
    expect(screen.container.textContent).not.toContain("**");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />);
    expect(screen.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("持续对话：");
  });

  it.each(["static", "streaming"] as const)("repairs punctuation-adjacent Chinese text in %s mode", async (mode) => {
    const buffer = new AppendOnlyTextBuffer("结论： **本地实现。");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode={mode} />);
    buffer.append("**准确说。");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode={mode} />);
    expect(screen.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("本地实现");
    expect(screen.container.textContent).toBe("结论： 本地实现。准确说。");
  });

  it("preserves code and escaped literal markers", async () => {
    await using screen = await render(<MessageResponse mode="static">{"`**持续对话： **`\n\n```text\n**持续对话： **\n```\n\n\\*\\*持续对话： \\*\\*"}</MessageResponse>);
    expect(screen.container.querySelector('[data-streamdown="strong"]')).toBeNull();
    expect(screen.container.querySelector("code")?.textContent).toBe("**持续对话： **");
  });

  it.each(["static", "streaming"] as const)("renders bold text spanning inline code in %s mode", async (mode) => {
    const buffer = new AppendOnlyTextBuffer("**0.164.0 支持 `feedback/save`。");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode={mode} />);
    for (const chunk of ["*", "*", "之前我把本地检出的版本误当成了 0.164.0。指令已核对。"]) {
      buffer.append(chunk);
      await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode={mode} />);
    }
    const strong = screen.container.querySelector('[data-streamdown="strong"]');
    expect(strong?.textContent).toBe("0.164.0 支持 feedback/save");
    expect(strong?.querySelector("code")?.textContent).toBe("feedback/save");
    expect(screen.container.textContent).not.toContain("**");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />);
    expect(screen.container.querySelector('[data-streamdown="strong"] code')?.textContent).toBe("feedback/save");
  });
});
