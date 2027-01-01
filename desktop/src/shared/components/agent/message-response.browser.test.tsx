import { describe, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { i18n } from "../../../i18n/i18n.js";
import { MessageResponse } from "@codexly/workbench/views/message-response";
import { LazyMessageResponse } from "@codexly/workbench/views/lazy-message-response";
import { TimelineImageProvider } from "../../../features/workbench/components/timeline-image-provider.js";
import { AppendOnlyTextBuffer } from "../../lib/append-only-text.js";

describe("时间线正文渲染", () => {
  it("快照有额外分块时以快照为准，不能只显示传入的纯文本", async () => {
    const buffer = new AppendOnlyTextBuffer("第一段");
    buffer.append(" **第二段**");
    await using screen = await render(
      <LazyMessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false}>
        第一段
      </LazyMessageResponse>,
    );
    await expect.element(screen.getByText("第二段")).toBeInTheDocument();
  });

  it("时间线流式纯文本结束时保留已挂载的段落", async () => {
    const text = "Initial words";
    const source = new AppendOnlyTextBuffer(text).getSnapshot();
    const view = (streaming: boolean) => (
      <LazyMessageResponse textSource={source} mode={streaming ? "streaming" : "static"} isAnimating={streaming}>
        {text}
      </LazyMessageResponse>
    );
    await using screen = await render(view(true));
    await expect.poll(() => screen.container.querySelector("[data-streaming-text-reveal]")?.textContent).toBe(text);
    const paragraph = screen.container.querySelector("p");
    await screen.rerender(view(false));
    expect(screen.container.querySelector("p")).toBe(paragraph);
  });
});

describe("MessageResponse file reference menu", () => {
  it("separates a bold title from a continuing numbered list while streaming", async () => {
    const buffer = new AppendOnlyTextBuffer("**优先处理**\n\n1. 第一项\n\n**功能与性能问题**\n4");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    buffer.append(". 第四项");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    await expect.element(screen.getByText("第四项", { exact: true })).toBeInTheDocument();
    const title = screen.getByText("功能与性能问题").element();
    expect(title.closest("p")?.textContent).toBe("功能与性能问题");
    expect(screen.container.querySelector('ol[start="4"] li')?.textContent).toBe("第四项");
  });

  it("reveals appended plain text without remounting the incremental paragraph", async () => {
    const buffer = new AppendOnlyTextBuffer("Initial words");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    const paragraph = screen.container.querySelector("p");
    const firstText = screen.container.querySelector("[data-streaming-text-reveal]");
    expect(firstText?.textContent).toBe("Initial words");

    buffer.append(" more words");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    expect(screen.container.querySelector("p")).toBe(paragraph);
    expect(screen.container.querySelector("[data-streaming-text-reveal]")?.textContent).toBe(" more words");
    expect(screen.container.textContent).toContain("Initial words more words");

    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating={false} />);
    expect(screen.container.querySelector("p")).toBe(paragraph);
    expect(screen.container.querySelector("[data-streaming-text-reveal]")).toBeNull();

    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />);
    expect(screen.container.querySelector("p")).toBe(paragraph);
    expect(screen.container.querySelector("[data-streaming-text-reveal]")).toBeNull();
  });

  it("animates parsed Markdown without retaining word wrappers after settling", async () => {
    await using screen = await render(
      <MessageResponse mode="streaming" isAnimating>{"A **formatted** reply"}</MessageResponse>,
    );
    expect(screen.container.querySelector("[data-sd-animate]")).not.toBeNull();

    await screen.rerender(
      <MessageResponse mode="static" isAnimating={false}>{"A **formatted** reply"}</MessageResponse>,
    );
    expect(screen.container.querySelector("[data-sd-animate]")).toBeNull();
    expect(screen.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("formatted");
  });

  it("previews oversized complex blocks and fully parses the same snapshot when streaming ends", async () => {
    const buffer = new AppendOnlyTextBuffer("Stable paragraph\n\n- **first**\n");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    const stable = screen.container.querySelector("p");
    buffer.append("- **next** list item\n".repeat(1_000));
    const snapshot = buffer.getSnapshot();
    await screen.rerender(<MessageResponse textSource={snapshot} mode="streaming" isAnimating />);
    expect(screen.container.querySelector("p")).toBe(stable);
    expect(screen.container.querySelector("[data-streaming-markdown-preview]")?.textContent).toContain("**next** list item");
    buffer.append("- **latest**");
    const finalSnapshot = buffer.getSnapshot();
    const firstPage = screen.container.querySelector("[data-streaming-markdown-preview] > span");
    await screen.rerender(<MessageResponse textSource={finalSnapshot} mode="streaming" isAnimating />);
    expect(screen.container.querySelector("[data-streaming-markdown-preview] > span")).toBe(firstPage);
    expect(screen.container.textContent).toContain("**latest**");
    await screen.rerender(<MessageResponse textSource={finalSnapshot} mode="static" isAnimating={false} />);
    // Worker 完成前保留预览；结束状态与异步尾部提交都不能重挂历史段落。
    expect(screen.container.querySelector("p")).toBe(stable);
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-streaming-markdown-preview]")).toBeNull();
    }, { timeout: 5_000 });
    expect(screen.container.querySelector("p")).toBe(stable);
    expect(screen.container.querySelectorAll("li")).toHaveLength(1_002);
    expect(screen.container.querySelector('li:last-child [data-streamdown="strong"]')?.textContent).toBe("latest");
  });

  it("keeps stable paragraphs mounted across block page boundaries", async () => {
    const paragraph = vi.fn(({ children }: { children?: React.ReactNode }) => <p>{children}</p>);
    const components = { p: paragraph };
    const buffer = new AppendOnlyTextBuffer(Array.from({ length: 64 }, (_, i) => `Paragraph ${i}\n\n`).join(""));
    await using screen = await render(<MessageResponse components={components} textSource={buffer.getSnapshot()} mode="streaming" />);
    const first = screen.container.querySelector("p");
    paragraph.mockClear();
    buffer.append("New paragraph\n\n");
    await screen.rerender(<MessageResponse components={components} textSource={buffer.getSnapshot()} mode="streaming" />);
    expect(screen.container.querySelector("p")).toBe(first);
    expect(paragraph.mock.calls.length).toBeLessThanOrEqual(3);
    await expect.element(screen.getByText("New paragraph")).toBeVisible();
  });

  it("appends plain text pages and restores Markdown when syntax arrives", async () => {
    const buffer = new AppendOnlyTextBuffer("ordinary text ".repeat(400));
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    const firstPage = screen.container.querySelector("p > span");
    buffer.append("latest words");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    expect(screen.container.querySelector("p > span")).toBe(firstPage);
    expect(screen.container.textContent).toContain("latest words");
    buffer.append(" **formatted**");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    expect(screen.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("formatted");
  });

  it("streams code lines without remounting history and reconciles a closing fence", async () => {
    const buffer = new AppendOnlyTextBuffer("```ts\n" + "const value = `template`;\n".repeat(64));
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    const firstLine = screen.container.querySelector("[data-streaming-code-line]");
    expect(firstLine).not.toBeNull();
    buffer.append("const last = 2;\n");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    expect(screen.container.querySelector("[data-streaming-code-line]")).toBe(firstLine);
    expect(screen.container.querySelector("code")?.textContent).toContain("const last = 2;");
    expect(screen.container.querySelector("[data-streaming-text-reveal]")).toBeNull();
    buffer.append("```\n\nDone");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    await expect.element(screen.getByText("Done")).toBeVisible();
    expect(screen.container.querySelector("[data-streaming-code-line]")).toBeNull();
  });

  it("copies the latest incremental code and preserves whole-document options", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      const buffer = new AppendOnlyTextBuffer("```ts\nconst first = 1;");
      await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
      buffer.append("\nconst second = 2;");
      await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
      await screen.getByRole("button", { name: "Copy code" }).click();
      expect(writeText).toHaveBeenCalledWith("const first = 1;\nconst second = 2;");
      const rtl = new AppendOnlyTextBuffer("שלום");
      await screen.rerender(<MessageResponse textSource={rtl.getSnapshot()} mode="streaming" dir="auto" />);
      expect(screen.container.querySelector('[dir="rtl"]')).not.toBeNull();
    } finally {
      writeText.mockRestore();
    }
  });

  it("renders chunk updates and authoritative replacements", async () => {
    const buffer = new AppendOnlyTextBuffer("First paragraph\n\n");
    await using screen = await render(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    await expect.element(screen.getByText("First paragraph")).toBeVisible();
    buffer.append("[main.ts](/workspace/src/main.ts:12)");
    await screen.rerender(<MessageResponse textSource={buffer.getSnapshot()} mode="streaming" />);
    expect(screen.container.querySelectorAll("[data-file-reference]")).toHaveLength(1);
    await expect.element(screen.getByText("First paragraph")).toBeVisible();
    const replacement = new AppendOnlyTextBuffer("Final answer");
    await screen.rerender(<MessageResponse textSource={replacement.getSnapshot()} mode="static" />);
    await expect.element(screen.getByText("Final answer")).toBeVisible();
    expect(screen.container.querySelectorAll("[data-file-reference]")).toHaveLength(0);
    expect(screen.container.textContent).not.toContain("First paragraph");
  });

  it.each([
    ["/workspace/src/main.ts:12", "/workspace/src/main.ts"],
    ["file:///workspace/src/main%20file.ts#L12", "/workspace/src/main file.ts"],
  ])("opens the containing folder from a streaming reference %s", async (href, path) => {
    const onOpenFileReference = vi.fn();
    await using screen = await render(
      <MessageResponse mode="streaming" onOpenFileReference={onOpenFileReference}>
        {"[main.ts](" + href + ")"}
      </MessageResponse>,
    );
    const reference = screen.container.querySelector<HTMLElement>("[data-file-reference]");
    expect(reference).not.toBeNull();
    reference?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

    const action = screen.getByText(
      i18n.t("openMenu.openContainingFolder", { ns: "workbench" }),
    );
    await expect.element(action).toBeVisible();
    await action.click();

    expect(onOpenFileReference).toHaveBeenCalledWith(
      { lineNumber: 12, path },
      "containing-folder",
    );
  });

  it("缺少工作目录时禁止将相对路径当作绝对路径复制", async () => {
    await using screen = await render(
      <MessageResponse mode="static" onOpenFileReference={vi.fn()}>
        {"[原型](docs/tenant-users-v1.html)"}
      </MessageResponse>,
    );
    screen.container.querySelector<HTMLElement>("[data-file-reference]")
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const action = screen.getByRole("menuitem", { name: i18n.t("openMenu.copyAbsolutePath", { ns: "workbench" }) });
    await expect.element(action).toHaveAttribute("aria-disabled", "true");
  });

  it.each([
    ["C:\\workspace\\src\\main.ts:12", "C:/workspace/src/main.ts"],
    ["docs/tenant-users-v1.html", "D:\\task\\docs\\tenant-users-v1.html"],
  ])("copies the absolute path from %s", async (href, expected) => {
    const onOpenFileReference = vi.fn();
    let copiedText: string | undefined;
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
      copiedText = text;
    });
    const copySelection = vi.spyOn(document, "execCommand").mockImplementation((command) => {
      const field = document.activeElement;
      if (command !== "copy" || !(field instanceof HTMLTextAreaElement)) return false;
      copiedText = field.value.slice(field.selectionStart, field.selectionEnd);
      return true;
    });
    try {
      await using screen = await render(
        <TimelineImageProvider projectId="project" taskId="task" rootPath="D:\task">
          <MessageResponse mode="streaming" onOpenFileReference={onOpenFileReference}>
            {"[file](" + href + ")"}
          </MessageResponse>
        </TimelineImageProvider>,
      );
      screen.container
        .querySelector<HTMLElement>("[data-file-reference]")
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));

      const action = screen.getByText(i18n.t("openMenu.copyAbsolutePath", { ns: "workbench" }));
      await expect.element(action).toBeVisible();
      await action.click();

      await expect.poll(() => copiedText).toBe(expected);
      expect(onOpenFileReference).not.toHaveBeenCalled();
    } finally {
      copySelection.mockRestore();
      writeText.mockRestore();
    }
  });
});
