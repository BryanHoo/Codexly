import { ConversationList } from "@codexly/ui/agent/conversation";
import { AppendOnlyTextBuffer } from "@codexly/frontend-core/append-only-text";
import { createTaskItemKey } from "@codexly/frontend-core";
import { useRef } from "react";
import { expect, it } from "vitest";
import { MessageResponse as WebResponse } from "../../../apps/web/src/shared/components/agent/message-response.js";
import { HistoryNavigation as WebSearch } from "../../../apps/web/src/features/search/history-navigation.js";
import { MessageResponse as DesktopResponse } from "../../src/shared/components/agent/message-response.js";
import { HistoryNavigation as DesktopSearch } from "../../src/features/search/history-navigation.js";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

const paragraph = (i: number) => `段落 ${String(i).padStart(3, "0")}`;
const markdown = (length: number) =>
  Array.from({ length }, (_, i) => `**${paragraph(i)}** 和 *说明*`).join("\n\n");
const viewportStyle = { height: 320, width: 360, overflowY: "auto" } as const;

for (const [name, Response, Search] of [
  ["Web", WebResponse, WebSearch],
  ["桌面", DesktopResponse, DesktopSearch],
] as const) {
  it(`${name} 普通回复不分窗，长回复仅挂载视口附近和末尾，移出后保留实测高度`, async () => {
    const buffer = new AppendOnlyTextBuffer(
      markdown(200).replace("和 *说明*", "窄屏折行".repeat(30)),
    );
    const view = () => (
      <div data-slot="message-scroller-viewport" style={viewportStyle}>
        <Response textSource={buffer.getSnapshot()} mode="streaming" isAnimating />
      </div>
    );
    await using screen = await render(view());
    const viewport = screen.container.firstElementChild as HTMLElement;
    expect(viewport.querySelectorAll("p")).toHaveLength(200);
    expect(viewport.querySelector("[data-markdown-chunk]")).toBeNull();
    buffer.append("\n\n**新增段落**");
    await screen.rerender(view());
    expect(viewport.querySelectorAll("p").length).toBeLessThan(100);
    const first = viewport.querySelector("p")!;
    expect(first.textContent).toContain(paragraph(0));
    const chunk = first.closest("[data-markdown-chunk]")!;
    const height = chunk.getBoundingClientRect().height;
    const chunks = viewport.querySelectorAll("[data-markdown-chunk]");
    const oldTail = chunks[chunks.length - 2]!;
    expect(oldTail.querySelector("p")).not.toBeNull();
    expect(chunks[chunks.length - 1]!.textContent).toContain("新增段落");
    const middle = chunks[Math.floor(chunks.length / 2)]!;
    expect(middle.textContent).toBe("");
    middle.scrollIntoView({ block: "center" });
    await expect.poll(() => middle.querySelector("p")).not.toBeNull();
    await expect.poll(() => first.isConnected).toBe(false);
    expect(chunk.getBoundingClientRect().height).toBeCloseTo(height, 1);
    const visible = middle.querySelector("p");
    buffer.append("继续输出");
    await screen.rerender(view());
    expect(middle.querySelector("p")).toBe(visible);
    expect(viewport.textContent).toContain("新增段落继续输出");
    buffer.append("\n\n" + markdown(40) + "\n\n**跨页末尾**");
    await screen.rerender(view());
    await expect.poll(() => oldTail.textContent).toBe("");
    expect(middle.querySelector("p")).toBe(visible);
    expect(viewport.textContent).toContain("跨页末尾");
    viewport.scrollTop = 0;
    await expect.poll(() => chunk.textContent).toContain(paragraph(0));
  });

  it(`${name} 跨占位选中和立即复制可读取全文，清空选区后重新卸载`, async () => {
    const source = new AppendOnlyTextBuffer(markdown(400)).getSnapshot();
    await using screen = await render(
      <div data-slot="message-scroller-viewport" style={viewportStyle}>
        <Response textSource={source} mode="static" />
      </div>,
    );
    const viewport = screen.container.firstElementChild!;
    const selection = window.getSelection()!;
    const select = () => {
      const range = document.createRange();
      range.setStartBefore(viewport.querySelector("p")!);
      range.setEndAfter([...viewport.querySelectorAll("p")].at(-1)!);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    try {
      expect(viewport.textContent).not.toContain(paragraph(199));
      select();
      viewport.dispatchEvent(new ClipboardEvent("copy", { bubbles: true }));
      expect(selection.toString().match(/段落 \d+/g)).toHaveLength(400);
      selection.removeAllRanges();
      await expect.poll(() => viewport.textContent).not.toContain(paragraph(199));
      select();
      await expect.poll(() => selection.toString()).toContain(paragraph(199));
      viewport.scrollTop = viewport.scrollHeight;
      await expect.poll(() => selection.toString().match(/段落 \d+/g)).toHaveLength(400);
    } finally {
      selection.removeAllRanges();
    }
  });

  it(`${name} 搜索可高亮屏外段落，离开命中后恢复分窗`, async () => {
    const source = new AppendOnlyTextBuffer(markdown(400)).getSnapshot();
    const query = paragraph(199);
    const target = { turnId: "turn", itemId: "message", query, highlightText: query };
    function Results({ searching }: { searching: boolean }) {
      const container = useRef<HTMLDivElement>(null);
      return (
        <div ref={container} data-slot="message-scroller-viewport" style={viewportStyle}>
          <div data-conversation-anchor={createTaskItemKey("turn", "message")}>
            <Response textSource={source} mode="static" />
          </div>
          {searching && (
            <Search
              containerRef={container}
              navigate={() => undefined}
              target={target}
              turnIds={["turn"]}
            />
          )}
        </div>
      );
    }
    await using screen = await render(<Results searching={false} />);
    expect(screen.container.textContent).not.toContain(query);
    await screen.rerender(<Results searching />);
    await expect.poll(() => screen.container.textContent).toContain(query);
    await expect
      .poll(() => {
        const highlight = CSS.highlights.get("global-search-match");
        return (
          highlight && Array.from(highlight, (range) => range instanceof Range && range.toString())
        );
      })
      .toContain(query);
    await screen.rerender(<Results searching={false} />);
    await expect.poll(() => screen.container.textContent).not.toContain(query);
  });
}

it("滚出视口后只保留有焦点的历史分块，失焦后释放，回读不重播流式动画", async () => {
  const source = new AppendOnlyTextBuffer(
    "[首段链接](#first)\n\n" +
      Array.from({ length: 300 }, (_, index) => paragraph(index)).join("\n\n"),
  ).getSnapshot();
  await using screen = await render(
    <div data-slot="message-scroller-viewport" style={viewportStyle}>
      <DesktopResponse textSource={source} mode="streaming" isAnimating />
    </div>,
  );
  const viewport = screen.container.firstElementChild!;
  const link = viewport.querySelector("a")!;
  link.focus({ preventScroll: true });
  const chunks = viewport.querySelectorAll("[data-markdown-chunk]");
  const middle = chunks[Math.floor(chunks.length / 2)]!;
  middle.scrollIntoView({ block: "center" });
  await expect.poll(() => middle.querySelector("p")).not.toBeNull();
  expect(document.activeElement).toBe(link);
  expect(viewport.querySelectorAll("p").length).toBeLessThan(120);
  link.blur();
  await expect.poll(() => link.isConnected).toBe(false);
  viewport.scrollTop = 0;
  await expect.poll(() => viewport.querySelector("a")).not.toBeNull();
  expect(chunks[0]!.textContent).toContain(paragraph(0));
  expect(chunks[0]!.querySelector("[data-streaming-text-reveal]")).toBeNull();
  expect(chunks[chunks.length - 1]!.querySelector("[data-streaming-text-reveal]")).not.toBeNull();
});

it("窄屏长回复在 Worker 收尾后跟随到底，阅读中展开上方占位不挪动当前段落", async () => {
  const long = Array.from(
    { length: 400 },
    (_, i) => `**${paragraph(i)}** ${"折行正文。".repeat(12)}`,
  ).join("\n\n");
  const source = new AppendOnlyTextBuffer(long).getSnapshot();
  await using screen = await render(
    <ConversationList
      conversationId="markdown-window"
      scrollLabel="回到底部"
      items={["reply"]}
      getItemKey={(id) => id}
      style={{ height: 400, width: 360 }}
      renderItem={() => (
        <div data-conversation-anchor="reply">
          <DesktopResponse textSource={source} mode="static" />
        </div>
      )}
    />,
  );
  const viewport = screen.container.querySelector<HTMLElement>(
    '[data-slot="message-scroller-viewport"]',
  )!;
  const chunks = () => viewport.querySelectorAll<HTMLElement>("[data-markdown-chunk]");
  await expect.poll(() => chunks().length).toBeGreaterThan(8);
  await expect
    .poll(() => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop)
    .toBeLessThan(2);
  await expect.poll(() => chunks()[0]?.textContent).toBe("");
  const target = chunks()[Math.floor(chunks().length / 2)]!;
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, bubbles: true }));
  target.scrollIntoView({ block: "start" });
  await expect.poll(() => target.querySelector("p")).not.toBeNull();
  const top = () => target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  await expect.poll(() => Math.abs(top())).toBeLessThan(2);
  const anchor = target.closest("[data-conversation-anchor]")!;
  anchor.setAttribute("data-search-match", "true");
  await expect.poll(() => viewport.querySelectorAll("p").length).toBe(400);
  await expect.poll(() => Math.abs(top())).toBeLessThan(2);
  anchor.removeAttribute("data-search-match");
  await expect.poll(() => viewport.querySelectorAll("p").length).toBeLessThan(100);
  await expect.poll(() => Math.abs(top())).toBeLessThan(2);
});
