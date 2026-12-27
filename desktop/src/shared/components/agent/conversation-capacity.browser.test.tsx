import "../../styles/globals.css";
import { ConversationList } from "@codexly/ui/agent/conversation";
import { Message } from "@codexly/ui/agent/message";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import budgets from "../../../../../tests/performance-budgets.json";

it("关闭会话时不逐条重排剩余问题", async () => {
  const items = Array.from({ length: 100 }, (_, index) => String(index));
  await using screen = await render(
    <ConversationList
      conversationId="closing"
      scrollLabel="返回最新"
      items={items}
      getItemKey={(item) => item}
      renderItem={(item) => <Message from="user">{item}</Message>}
      style={{ height: 320 }}
    />,
  );
  await expect.element(screen.getByText("99", { exact: true })).toBeInTheDocument();
  const mounted = screen.container.querySelectorAll('[data-role="user"]').length;
  // 用 DOM 顺序比较的次数检测平方级退化，避免依赖设备时钟。
  const compare = vi.spyOn(Node.prototype, "compareDocumentPosition");
  try {
    await screen.unmount();
    expect(compare.mock.calls.length).toBeLessThan(mounted * 2);
  } finally {
    compare.mockRestore();
  }
});

it("首个历史页也只构造附近的正文，追加回合不重复构造留在窗口内的正文", async () => {
  const items = Array.from({ length: 21 }, (_, index) => String(index));
  const renderItem = vi.fn((item: string) => <p style={{ height: 280 }}>{item}</p>);
  const getItemKey = (item: string) => item;
  const view = (count: number) => (
    <ConversationList
      conversationId="growing"
      scrollLabel="返回最新"
      items={items.slice(0, count)}
      getItemKey={getItemKey}
      renderItem={renderItem}
      style={{ height: 320 }}
    />
  );
  await using screen = await render(view(20));
  await expect.element(screen.getByText("19", { exact: true })).toBeInTheDocument();
  expect(renderItem.mock.calls.some(([item]) => item === "0")).toBe(false);
  renderItem.mockClear();
  await screen.rerender(view(21));
  await expect.element(screen.getByText("20", { exact: true })).toBeInTheDocument();
  expect(renderItem.mock.calls.map(([item]) => item)).toEqual(["20"]);
});

it("千回合只挂载可见窗口，页脚更新复用正文，屏外变更在导航到内部消息时生效", async () => {
  const items = Array.from({ length: budgets.activeConversation.singlePaneTurns }, (_, i) => `turn-${String(i)}`);
  const getItemKey = (item: string) => item;
  const renderItem = vi.fn((item: string) => (
    <div style={{ height: 1200 }}>
      <div style={{ height: 800 }} />
      <p data-conversation-anchor={item}>{item}</p>
    </div>
  ));
  let navigate!: (index: number, anchorId: string) => void;
  const view = (signal: number, turns = items) => (
    <ConversationList
      conversationId="capacity"
      scrollLabel="返回最新"
      scrollToBottomSignal={signal}
      items={turns}
      getItemKey={getItemKey}
      renderItem={renderItem}
      renderNavigation={(go) => { navigate = go; return <span>导航</span>; }}
      footer={<p>页脚 {signal}</p>}
      style={{ height: 600, width: 800 }}
    />
  );
  await using screen = await render(view(0));
  const viewport = screen.getByRole("region").element();
  const rows = () => viewport.querySelectorAll('[data-conversation-row="turn"]');
  const last = screen.getByText(items.at(-1)!, { exact: true }).element();
  await expect.poll(() => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(2);
  // WebKit 可能在 scrollTop 更新后才派发 scroll。等可视窗口与常驻尾行相连，再统计页脚引起的重绘。
  await expect.poll(() => {
    const mounted = rows();
    return Number(mounted[0]?.getAttribute("data-index")) + mounted.length;
  }).toBe(items.length);
  expect(rows().length).toBeLessThan(20);
  expect(renderItem.mock.calls.length).toBeLessThan(20);
  renderItem.mockClear();
  await screen.rerender(view(1));
  await expect.element(screen.getByText("页脚 1")).toBeInTheDocument();
  const replacement = items.slice();
  replacement[123] = "updated-turn";
  await screen.rerender(view(1, replacement));
  expect(renderItem).not.toHaveBeenCalled();
  navigate(123, "updated-turn");
  const target = screen.getByText("updated-turn", { exact: true });
  await expect.element(target).toBeInTheDocument();
  await expect.poll(() => Math.abs(target.element().getBoundingClientRect().top - viewport.getBoundingClientRect().top)).toBeLessThan(2);
  expect(rows().length).toBeLessThan(20);
  expect(last.isConnected).toBe(true);
  await screen.getByRole("button", { name: "返回最新" }).click();
  await expect.poll(() => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(2);
  await expect.element(target).not.toBeInTheDocument();
});
