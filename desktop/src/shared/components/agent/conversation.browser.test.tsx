import { i18n } from "@codexly/workbench/i18n";
import "../../styles/globals.css";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";

import { ConversationList } from "@codexly/workbench/views/conversation";
import { MessageAction } from "@codexly/workbench/views/message";
import { TooltipProvider } from "../core/tooltip.js";

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function nextFrames(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) await nextFrame();
}

async function settleConversationScroll(): Promise<void> {
  await new Promise((resolve) => window.setTimeout(resolve, 180));
  await nextFrames();
}

describe("Conversation visual anchor", () => {
  it("长会话卸载屏外正文，保留已选正文和键盘焦点直到释放", async () => {
    const items = Array.from({ length: 100 }, (_, index) => `问题 ${index + 1}`);
    let copied = "";
    await using screen = await render(
      <TooltipProvider delayDuration={0}>
        <ConversationList
          conversationId="long-actions"
          items={items}
          getItemKey={(item) => item}
          renderItem={(item) => (
            <div style={{ height: 160 }}>
              <p>{item}</p>
              <MessageAction tooltip={`复制${item}`} onClick={() => { copied = item; }}>复制</MessageAction>
            </div>
          )}
          style={{ height: 360 }}
        />
      </TooltipProvider>,
    );
    const viewport = screen.getByRole("region").element() as HTMLElement;
    const count = () => viewport.querySelectorAll('[data-conversation-row] [data-slot="tooltip-trigger"]').length;
    await settleConversationScroll();
    expect(count()).toBeGreaterThan(0);
    expect(count()).toBeLessThan(30);
    const question = screen.getByText("问题 1", { exact: true });
    await expect.element(question).not.toBeInTheDocument();
    const scroll = async (top: number) => {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      viewport.scrollTop = top;
      await settleConversationScroll();
    };
    await scroll(0);
    const first = question.element();
    const second = screen.getByText("问题 2", { exact: true }).element();
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(second, 1);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await nextFrames();
    await scroll(viewport.scrollHeight);
    expect(first.isConnected).toBe(true);
    expect(second.isConnected).toBe(true);
    await scroll(0);
    const copy = screen.getByRole("button", { name: "复制问题 1", exact: true });
    await expect.element(copy).toHaveAttribute("data-slot", "tooltip-trigger");
    expect(selection.toString()).toMatch(/问题 1[\s\S]*问题 2/u);
    selection.removeAllRanges();
    await copy.hover();
    await expect.element(page.getByRole("tooltip")).toHaveTextContent("复制问题 1");
    await copy.click();
    expect(copied).toBe("问题 1");
    const focused = copy.element() as HTMLElement;
    focused.focus();
    // WebKit 在聚焦后异步将按钮滚到视口内，等这次定位结束再模拟用户翻页。
    await settleConversationScroll();
    viewport.scrollTop = viewport.scrollHeight;
    await settleConversationScroll();
    expect(document.activeElement).toBe(focused);
    expect(viewport.scrollTop).toBeGreaterThan(viewport.clientHeight);
    focused.blur();
    await expect.element(question).not.toBeInTheDocument();
    expect(count()).toBeLessThan(30);
  });

  it("不同回合的消息操作提示跟随悬停与键盘焦点，切换会话时关闭", async () => {
    const view = (conversationId: string) => (
      <TooltipProvider delayDuration={0}>
        <ConversationList
          conversationId={conversationId}
          items={["复制", "编辑"]}
          getItemKey={(label) => label}
          renderItem={(label) => <MessageAction tooltip={label}>{label}</MessageAction>}
          style={{ height: 320 }}
        />
      </TooltipProvider>
    );
    await using screen = await render(view("first"));
    const tooltip = page.getByRole("tooltip");
    const copy = screen.getByRole("button", { name: "复制" });
    const edit = screen.getByRole("button", { name: "编辑" });
    await copy.hover();
    await expect.element(tooltip).toHaveTextContent("复制");
    await edit.hover();
    await expect.element(tooltip).toHaveTextContent("编辑");
    await userEvent.keyboard("{Escape}");
    await expect.element(tooltip).not.toBeInTheDocument();
    // 移走指针，否则切换会话后相同位置的新按钮会再次触发悬停。
    await edit.unhover();
    await userEvent.keyboard("{Tab}");
    (copy.element() as HTMLElement).focus();
    await expect.element(copy).toHaveFocus();
    await expect.element(tooltip).toHaveTextContent("复制");
    await screen.rerender(view("second"));
    await expect.element(tooltip).not.toBeInTheDocument();
  });

  it("焦点切回聊天滚动区时不显示整圈外框，消息内按钮保留键盘焦点提示", async () => {
    await using screen = await render(
      <ConversationList
        conversationId="focus-return"
        items={["消息操作"]}
        getItemKey={(label) => label}
        renderItem={(label) => <div style={{ height: 640 }}><button type="button">{label}</button></div>}
        style={{ height: 320 }}
      />,
    );
    const viewport = screen.getByRole("region").element() as HTMLElement;
    const button = screen.getByRole("button", { name: "消息操作" }).element() as HTMLElement;
    viewport.focus();
    button.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(getComputedStyle(button).outlineStyle).not.toBe("none");
    viewport.focus();
    expect(viewport.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(viewport).outlineStyle).toBe("none");
  });

  it("历史导航后立即重新测量尾部时保持目标位置", async () => {
    let navigateToHistory: () => void = () => undefined;
    let resizeFooter: () => void = () => undefined;
    const items = Array.from({ length: 20 }, (_, index) => `turn-${String(index)}`);
    function NavigationHarness() {
      const [footerHeight, setFooterHeight] = useState(80);
      useEffect(() => {
        resizeFooter = () => setFooterHeight(160);
        return () => { resizeFooter = () => undefined; };
      }, []);
      return (
        <ConversationList
          conversationId="history-navigation-measurement"
          getItemKey={(turnId) => turnId}
          items={items}
          footer={<div style={{ height: footerHeight }}>footer</div>}
          renderItem={(turnId) => (
            <div data-conversation-anchor={turnId} style={{ height: 240 }}>
              {turnId}
            </div>
          )}
          renderNavigation={(navigate) => {
            navigateToHistory = () => navigate(2, "turn-2");
            return null;
          }}
          style={{ height: 320, overflowY: "auto" }}
        />
      );
    }
    await using screen = await render(<NavigationHarness />);
    await settleConversationScroll();
    // 模拟 WebKit 原生 scroll 事件尚未送达时，异步尾部内容已经触发同步测量。
    navigateToHistory();
    flushSync(resizeFooter);
    await settleConversationScroll();
    const container = screen.getByRole("region").element();
    const target = container.querySelector<HTMLElement>('[data-conversation-anchor="turn-2"]');
    expect(target).not.toBeNull();
    const viewport = container.getBoundingClientRect();
    const bounds = target!.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(viewport.top - 10);
    expect(bounds.top).toBeLessThan(viewport.bottom);
  });

  it("从短任务切换到长任务且视口收缩后保持最新位置置底", async () => {
    let showLongTask = () => undefined;
    let showShortTask = () => undefined;
    function TaskSwitchHarness() {
      const [longTaskVisible, setLongTaskVisible] = useState(false);
      const items = longTaskVisible
        ? Array.from({ length: 207 }, (_, index) => `long-turn-${String(index)}`)
        : ["short-turn-0"];
      useEffect(() => {
        showLongTask = () => {
          setLongTaskVisible(true);
        };
        showShortTask = () => {
          setLongTaskVisible(false);
        };
        return () => {
          showLongTask = () => undefined;
          showShortTask = () => undefined;
        };
      }, []);
      return (
        <ConversationList
          conversationId={longTaskVisible ? "task-long" : "task-short"}
          getItemKey={(turnId) => turnId}
          items={items}
          key={longTaskVisible ? "task-long" : "task-short"}
          renderItem={(turnId, index) => (
            <div style={{ height: longTaskVisible ? 80 + (index % 7) * 180 : 80 }}>{turnId}</div>
          )}
          style={{ height: 320, overflowY: "auto" }}
        />
      );
    }
    await using screen = await render(<TaskSwitchHarness />);
    let container = screen.getByRole("region").element();
    await settleConversationScroll();

    expect(container.getAttribute("data-slot")).toBe("message-scroller-viewport");
    showLongTask();
    await settleConversationScroll();
    container = screen.getByRole("region").element();
    container.style.height = "240px";
    await settleConversationScroll();

    expect(container.textContent).toContain("long-turn-206");
    expect(container.scrollHeight - container.scrollTop - container.clientHeight).toBeLessThan(1);

    showShortTask();
    await settleConversationScroll();
    showLongTask();
    await settleConversationScroll();
    container = screen.getByRole("region").element();

    expect(container.textContent).toContain("long-turn-206");
    expect(container.scrollHeight - container.scrollTop - container.clientHeight).toBeLessThan(1);
  });

  it("使用合并占位保留长历史滚动范围，屏外回合没有正文和行外壳", async () => {
    const items = Array.from({ length: 207 }, (_, index) => `turn-${String(index)}`);
    await using screen = await render(
      <ConversationList
        conversationId="task-loaded-history"
        getItemKey={(turnId) => turnId}
        items={items}
        renderItem={(turnId) => <div style={{ height: 120 }}>{turnId}</div>}
        style={{ height: 320, overflowY: "auto" }}
      />,
    );

    await nextFrame();
    await nextFrame();
    const container = screen.getByRole("region").element();
    const turns = container.querySelectorAll<HTMLElement>('[data-conversation-row="turn"]');

    expect(turns.length).toBeGreaterThan(0);
    expect(turns.length).toBeLessThan(20);
    expect(container.querySelectorAll("[data-message-id]").length).toBe(turns.length);
    expect(container.querySelector("[data-conversation-content]")!.children.length).toBeLessThan(25);
    expect(container.scrollHeight).toBeGreaterThan(10_000);
    expect(container.textContent).toContain("turn-206");
    for (const turn of turns) {
      expect(turn.style.position).toBe("");
      expect(turn.style.top).toBe("");
      expect(turn.style.transform).toBe("");
    }
  });

  it("视口上方的 Turn 恢复真实高度后保持当前 Turn 位置", async () => {
    const items = Array.from({ length: 20 }, (_, index) => `turn-${String(index)}`);
    await using screen = await render(
      <ConversationList
        conversationId="task-with-long-history"
        getItemKey={(turnId) => turnId}
        items={items}
        renderItem={(turnId) => <div style={{ height: 240 }}>{turnId}</div>}
        style={{ height: 320, overflowAnchor: "none", overflowY: "auto" }}
      />,
    );
    const container = screen.getByRole("region").element();

    // 先完成任务切换置底，再模拟用户在历史中段阅读。
    await settleConversationScroll();
    container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    container.scrollTop = Math.floor((container.scrollHeight - container.clientHeight) / 2);
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settleConversationScroll();
    const containerTop = container.getBoundingClientRect().top;
    const turns = Array.from(
      container.querySelectorAll<HTMLElement>('[data-conversation-row="turn"]'),
    );
    const anchor = turns.find((turn) => turn.getBoundingClientRect().top >= containerTop);
    const source = turns.find((turn) => turn.getBoundingClientRect().bottom <= containerTop);

    expect(anchor).toBeDefined();
    expect(source).toBeDefined();
    if (anchor === undefined || source === undefined) return;
    const anchorTop = anchor.getBoundingClientRect().top;

    source.style.height = "1140px";
    await nextFrame();
    await nextFrame();

    expect(Math.abs(anchor.getBoundingClientRect().top - anchorTop)).toBeLessThan(1);
  });

  it("仅在已经置底时跟随追加 Turn", async () => {
    let appendTurn = () => undefined;
    function AppendHarness() {
      const [items, setItems] = useState(() =>
        Array.from({ length: 20 }, (_, index) => `turn-${String(index)}`),
      );
      useEffect(() => {
        appendTurn = () => {
          setItems((current) => [...current, `turn-${String(current.length)}`]);
        };
        return () => {
          appendTurn = () => undefined;
        };
      }, []);
      return (
        <ConversationList
          conversationId="task-append"
          footer={<div style={{ height: 40 }}>pending</div>}
          getItemKey={(turnId) => turnId}
          items={items}
          renderItem={(turnId) => <div style={{ height: 120 }}>{turnId}</div>}
          style={{ height: 320, overflowY: "auto" }}
        />
      );
    }
    await using screen = await render(<AppendHarness />);
    const container = screen.getByRole("region").element();
    await nextFrames();

    appendTurn();
    await settleConversationScroll();
    expect(container.scrollHeight - container.scrollTop - container.clientHeight).toBeLessThan(1);

    container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -240 }));
    container.scrollTop -= 240;
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settleConversationScroll();
    const readingPosition = container.scrollTop;
    appendTurn();
    await settleConversationScroll();

    expect(Math.abs(container.scrollTop - readingPosition)).toBeLessThan(1);
  });

  it("最后一个 Turn 流式增长时保持置底", async () => {
    let growLastTurn = () => undefined;
    function StreamingHarness() {
      const [lastTurnHeight, setLastTurnHeight] = useState(120);
      const items = Array.from({ length: 20 }, (_, index) => `turn-${String(index)}`);
      useEffect(() => {
        growLastTurn = () => {
          setLastTurnHeight((current) => current + 640);
        };
        return () => {
          growLastTurn = () => undefined;
        };
      }, []);
      return (
        <ConversationList
          conversationId="task-streaming"
          getItemKey={(turnId) => turnId}
          items={items}
          renderItem={(turnId, index) => (
            <div style={{ height: index === items.length - 1 ? lastTurnHeight : 120 }}>{turnId}</div>
          )}
          style={{ height: 320, overflowY: "auto" }}
        />
      );
    }
    await using screen = await render(<StreamingHarness />);
    const container = screen.getByRole("region").element();
    await settleConversationScroll();

    growLastTurn();
    await settleConversationScroll();

    expect(container.scrollHeight - container.scrollTop - container.clientHeight).toBeLessThan(1);
  });

  it("prepend 更早历史后保持当前可见 Turn", async () => {
    let prependHistory = () => undefined;
    function PrependHarness() {
      const [items, setItems] = useState(() =>
        Array.from({ length: 50 }, (_, index) => `turn-${String(index + 50)}`),
      );
      useEffect(() => {
        prependHistory = () => {
          setItems((current) => [
            ...Array.from({ length: 50 }, (_, index) => `turn-${String(index)}`),
            ...current,
          ]);
        };
        return () => {
          prependHistory = () => undefined;
        };
      }, []);
      return (
        <ConversationList
          conversationId="task-prepend"
          getItemKey={(turnId) => turnId}
          header={<div style={{ height: 40 }}>load older</div>}
          items={items}
          renderItem={(turnId) => <div style={{ height: 80 }}>{turnId}</div>}
          style={{ height: 320, overflowY: "auto" }}
        />
      );
    }
    await using screen = await render(<PrependHarness />);
    const container = screen.getByRole("region").element();
    await settleConversationScroll();
    container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    container.scrollTop = Math.floor((container.scrollHeight - container.clientHeight) / 2);
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settleConversationScroll();

    const scrollTopBeforePrepend = container.scrollTop;
    const scrollHeightBeforePrepend = container.scrollHeight;

    prependHistory();
    await settleConversationScroll();
    await expect
      .poll(
        () =>
          Math.abs(
            (container.scrollTop - scrollTopBeforePrepend) -
              (container.scrollHeight - scrollHeightBeforePrepend),
          ),
        { timeout: 5_000 },
      )
      .toBeLessThan(1);
  });

  it("向上滚动后允许用户离开底部", async () => {
    await using screen = await render(
      <ConversationList
        conversationId="task-user-scroll"
        getItemKey={(turnId) => turnId}
        items={["turn-0"]}
        renderItem={(turnId) => <div style={{ height: 1_600 }}>{turnId}</div>}
        style={{ height: 320, overflowY: "auto" }}
      />,
    );
    const container = screen.getByRole("region").element();

    await settleConversationScroll();
    container.scrollTop = container.scrollHeight - container.clientHeight;
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    container.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    container.scrollTop -= 120;
    container.dispatchEvent(new Event("scroll", { bubbles: true }));
    await nextFrame();
    const readingPosition = container.scrollTop;

    container.style.height = "240px";
    await settleConversationScroll();

    expect(container.scrollTop).toBeLessThan(container.scrollHeight - container.clientHeight);
    expect(Math.abs(container.scrollTop - readingPosition)).toBeLessThan(1);
  });
});


it("拖动滚动条暂停跟随，点击回到底部后恢复流式跟随", async () => {
  let append = () => {};
  function Harness() {
    const [items, setItems] = useState(Array.from({length: 20}, (_, index) => String(index)));
    useEffect(() => { append = () => setItems(current => [...current, String(current.length)]); }, []);
    return <ConversationList conversationId="scrollbar-follow" items={items} getItemKey={item => item}
      renderItem={item => <div style={{height: 120}}>{item}</div>} style={{height:320}} />;
  }
  await using screen = await render(<Harness />);
  await settleConversationScroll();
  const viewport = screen.getByRole("region").element();
  viewport.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true}));
  viewport.scrollTop = 500;
  viewport.dispatchEvent(new Event("scroll", {bubbles:true}));
  await settleConversationScroll();
  const top = viewport.scrollTop;
  append();
  await settleConversationScroll();
  expect(Math.abs(viewport.scrollTop - top)).toBeLessThan(1);
  await screen.getByRole("button", {name:i18n.t("agentComponents.scrollToBottom", {ns:"conversation"})}).click();
  await settleConversationScroll();
  append();
  await settleConversationScroll();
  expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThan(1);
});
