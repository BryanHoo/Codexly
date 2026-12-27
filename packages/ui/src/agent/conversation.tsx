import { observeResize } from "../core/observe-resize.js";
import { TooltipLabel } from "../core/tooltip.js";
import { AgentMotionProvider } from "./motion.js";
import { MessageActionTooltips } from "./message.js";
import { useConversationLayout } from "./conversation-anchor.js";
import { useConversationWindow } from "./conversation-window.js";
import { ConversationReadingSpace } from "./conversation-reading-space.js";
import {
  ConversationPromptProvider,
  ConversationStickyPrompt,
} from "./conversation-sticky-prompt.js";
import {
  Fragment,
  createContext,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type HTMLAttributes,
  type Key,
  type ReactNode,
  type RefObject,
  type ReactElement,
} from "react";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScroller,
} from "../core/message-scroller.js";
import { cn } from "../lib/utils.js";

export type ConversationProps = HTMLAttributes<HTMLDivElement> & {
  conversationId: string;
  scrollToBottomSignal?: number;
  scrollLabel?: string;
  stickyPromptEnabled?: boolean;
};

const FollowActionContext = createContext<RefObject<() => void> | null>(null);
const PauseActionContext = createContext<RefObject<() => void> | null>(null);
const SubmissionSignalContext = createContext<number | undefined>(undefined);

/** 会话身份变化才重建滚动状态；流式增量不会重挂消息或重置用户阅读位置。 */
export function Conversation({
  conversationId,
  scrollToBottomSignal,
  scrollLabel,
  stickyPromptEnabled = false,
  children,
  className,
  style,
  ...props
}: ConversationProps) {
  const followAction = useRef<() => void>(() => undefined);
  const pauseAction = useRef<() => void>(() => undefined);
  const viewportRef = useRef<HTMLDivElement>(null);
  return (
    <MessageScrollerProvider
      key={conversationId}
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={24}
    >
      <AgentMotionProvider>
        <ConversationPromptProvider>
          <FollowActionContext.Provider value={followAction}>
            <PauseActionContext.Provider value={pauseAction}>
              <MessageScroller
                className={cn("flex-1", className)}
                style={{ ...style, overflow: "hidden" }}
              >
                <SubmissionSignalContext.Provider value={scrollToBottomSignal}>
                  {/* 窗口切换也会在首行前挂载节点。前插由虚拟列表按回合键补偿，避免滚动器误把跳转当作补页。 */}
                  <MessageScrollerViewport
                    ref={viewportRef}
                    preserveScrollOnPrepend={false}
                    {...props}
                  >
                    {/* 关闭时卸载摘要及其监听；用户消息注册仍供发送定位与阅读留白复用。 */}
                    {stickyPromptEnabled ? (
                      <ConversationStickyPrompt
                        viewportRef={viewportRef}
                        pauseAction={pauseAction}
                      />
                    ) : null}
                    <MessageActionTooltips>{children}</MessageActionTooltips>
                  </MessageScrollerViewport>
                </SubmissionSignalContext.Provider>
                <ConversationReadingSpace viewportRef={viewportRef} signal={scrollToBottomSignal} />
                {scrollLabel === undefined ? null : (
                  <ConversationScrollButton label={scrollLabel} />
                )}
              </MessageScroller>
            </PauseActionContext.Provider>
          </FollowActionContext.Provider>
        </ConversationPromptProvider>
      </AgentMotionProvider>
    </MessageScrollerProvider>
  );
}

export function ConversationContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <MessageScrollerContent
      data-conversation-content=""
      className={cn(
        "mx-auto w-full max-w-content px-4 pt-6 pb-[var(--conversation-reading-space,1.5rem)] sm:px-6 sm:pt-7",
        className,
      )}
      {...props}
    />
  );
}

export type ConversationItemsProps<T> = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  items: readonly T[];
  getItemKey: (item: T, index: number) => Key;
  renderItem: (item: T, index: number) => ReactNode;
  /** 比较同一位置的行内容。返回 true 表示 renderItem 的输入在语义上相同。 */
  areItemsEqual?: (previous: T, next: T) => boolean;
  header?: ReactNode;
  footer?: ReactNode;
  renderNavigation?: (
    navigate: (index: number, anchorId: string) => void,
    scrollbarWidth: number,
    container: RefObject<HTMLDivElement | null>,
  ) => ReactNode;
};

export function ConversationItems<T>({
  items,
  getItemKey,
  renderItem,
  areItemsEqual = Object.is,
  renderNavigation,
  header,
  footer,
  ...props
}: ConversationItemsProps<T>) {
  const contentRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const layoutActions = useConversationLayout(contentRef);
  const followAction = useContext(FollowActionContext);
  const pauseAction = useContext(PauseActionContext);
  useLayoutEffect(() => {
    if (followAction !== null)
      followAction.current = () => {
        layoutActions.current.follow();
      };
    if (pauseAction !== null)
      pauseAction.current = () => {
        layoutActions.current.pause();
      };
    return () => {
      if (followAction !== null) followAction.current = () => undefined;
      if (pauseAction !== null) pauseAction.current = () => undefined;
    };
  }, [followAction, pauseAction, layoutActions]);
  const submissionSignal = useContext(SubmissionSignalContext);
  const previousSubmission = useRef<{ value: number | undefined } | null>(null);
  useLayoutEffect(() => {
    // 返回聊天只恢复阅读位置；只有首次挂载或新的提交信号才重新启用底部跟随。
    if (
      previousSubmission.current?.value === submissionSignal &&
      previousSubmission.current !== null
    )
      return;
    previousSubmission.current = { value: submissionSignal };
    layoutActions.current.follow();
  }, [submissionSignal, layoutActions]);
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  const hasNavigation = renderNavigation !== undefined;
  const { scrollToMessage } = useMessageScroller();
  useLayoutEffect(() => {
    containerRef.current =
      contentRef.current?.closest<HTMLDivElement>('[data-slot="message-scroller-viewport"]') ??
      null;
  }, []);
  useLayoutEffect(() => {
    const viewport = containerRef.current;
    if (!viewport || !hasNavigation) return;
    const sync = () => {
      setScrollbarWidth(Math.max(0, viewport.offsetWidth - viewport.clientWidth));
    };
    sync();
    return observeResize(viewport, sync);
    // 导航工厂可以随父级更新；观察器只跟随入口的有无，避免每次更新反复退订与订阅。
  }, [hasNavigation]);
  const keyAt = useCallback(
    (index: number) => String(getItemKey(items[index] as T, index)),
    [items, getItemKey],
  );
  const [jump, setJump] = useState<{ index: number; anchorId: string } | null>(null);
  const { virtualizer, gap } = useConversationWindow(
    items.length,
    keyAt,
    contentRef,
    containerRef,
    layoutActions,
    jump?.index,
  );
  const turns = virtualizer.getVirtualItems();
  const measure = virtualizer.measureElement;
  const navigate = useCallback(
    (index: number, anchorId: string) => {
      if (index < 0 || index >= items.length) return;
      setJump({ index, anchorId });
    },
    [items.length],
  );
  useLayoutEffect(() => {
    const viewport = containerRef.current;
    if (!jump || !viewport || jump.index >= items.length) return;
    layoutActions.current.pause();
    // 滚动中虚拟列表会延迟测量。跳转前一次读完目标窗口的高度，防止超长回合的估算差把目标挤出窗口。
    const sizes = Array.from(
      viewport.querySelectorAll<HTMLElement>('[data-conversation-row="turn"]'),
      (row) => [Number(row.dataset["index"]), row.offsetHeight] as const,
    );
    for (const [index, size] of sizes) virtualizer.resizeItem(index, size);
    // 目标回合已经提交，先解除官方滚动器的尾部跟随，再对准回合内部的消息。
    scrollToMessage(keyAt(jump.index), { behavior: "instant", align: "start" });
    const anchor = Array.from(
      contentRef.current?.querySelectorAll<HTMLElement>("[data-conversation-anchor]") ?? [],
    ).find((node) => node.dataset["conversationAnchor"] === jump.anchorId);
    anchor?.scrollIntoView({ block: "start", behavior: "instant" });
    // WebKit 的原生 scroll 可能晚于下一帧。窗口收到实际位置后才能释放临时固定的跳转目标。
    const release = () => {
      setJump(null);
    };
    if (Math.abs(viewport.scrollTop - (virtualizer.scrollOffset ?? 0)) < 1) {
      release();
      return;
    }
    viewport.addEventListener("scroll", release, { once: true });
    return () => {
      viewport.removeEventListener("scroll", release);
    };
  }, [jump, items.length, keyAt, layoutActions, scrollToMessage, virtualizer]);

  const committed = useRef<{
    items: readonly T[];
    rows: Map<number, ReactElement>;
    renderer: typeof renderItem;
    keyOf: typeof getItemKey;
  } | null>(null);
  // 只缓存窗口内已提交的行。移出窗口时释放正文与订阅，前插后按新位置重算回合编号。
  const rows = useMemo(() => {
    const previous = committed.current;
    const reusable = previous?.renderer === renderItem && previous.keyOf === getItemKey;
    const next = new Map<number, ReactElement>();
    for (const { index, key } of turns) {
      const item = items[index] as T;
      const row = reusable ? previous.rows.get(index) : undefined;
      if (row?.key === key && previous && areItemsEqual(previous.items[index] as T, item)) {
        next.set(index, row);
      } else {
        next.set(
          index,
          <MessageScrollerItem
            key={key}
            messageId={String(key)}
            data-index={index}
            ref={measure}
            style={{ contentVisibility: "visible" }}
            data-conversation-row="turn"
          >
            {renderItem(item, index)}
          </MessageScrollerItem>,
        );
      }
    }
    return next;
  }, [turns, items, getItemKey, renderItem, areItemsEqual, measure]);
  useLayoutEffect(() => {
    committed.current = { items, rows, renderer: renderItem, keyOf: getItemKey };
  }, [items, rows, renderItem, getItemKey]);
  return (
    <>
      {renderNavigation?.(navigate, scrollbarWidth, containerRef)}
      <ConversationContent ref={contentRef} {...props}>
        {header}
        {turns.map((turn, i) => {
          const previous = turns[i - 1];
          // 每段连续的屏外回合只保留一个占位，扣除 flex 自带的行间距，正文仍由正常文档流排版。
          const skipped = turn.index > (previous?.index ?? -1) + 1;
          const height = turn.start - (previous ? previous.end + gap : 0) - gap;
          return (
            <Fragment key={turn.key}>
              {skipped && <div aria-hidden="true" className="shrink-0" style={{ height }} />}
              {rows.get(turn.index)}
            </Fragment>
          );
        })}
        {footer === undefined ? null : (
          <div className="space-y-6" data-conversation-row="footer">
            {footer}
          </div>
        )}
      </ConversationContent>
    </>
  );
}

export type ConversationListProps<T> = ConversationItemsProps<T> & {
  stickyPromptEnabled?: boolean;
  conversationId: string;
  scrollToBottomSignal?: number;
  scrollLabel: string;
};
export function ConversationList<T>({
  conversationId,
  scrollToBottomSignal,
  scrollLabel,
  stickyPromptEnabled = false,
  className,
  style,
  "aria-label": label,
  ...props
}: ConversationListProps<T>) {
  return (
    <Conversation
      scrollLabel={scrollLabel}
      stickyPromptEnabled={stickyPromptEnabled}
      conversationId={conversationId}
      {...(scrollToBottomSignal === undefined ? {} : { scrollToBottomSignal })}
      {...(label === undefined ? {} : { "aria-label": label })}
      className={className}
      style={style}
    >
      <ConversationItems {...props} />
    </Conversation>
  );
}

export function ConversationScrollButton({
  label,
  onClick,
  ...props
}: React.ComponentProps<typeof MessageScrollerButton> & { label: string }) {
  const followAction = useContext(FollowActionContext);
  return (
    <TooltipLabel tip={label}>
      <MessageScrollerButton
        aria-label={label}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) followAction?.current();
        }}
        className="rounded-pill shadow-floating"
        {...props}
      />
    </TooltipLabel>
  );
}
