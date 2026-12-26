import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
} from "react";
import type { ThemedToken } from "shiki/core";

import type { CodeBlockLanguage } from "./code-languages.js";
import {
  createCodePageLayout,
  createCodePageTokenStore,
  getCodePageLineTokens,
  type CodeBlockPage,
  type CodePageTokenState,
} from "./code-block-pages.js";
import type { tokenizeCode as tokenize } from "./code-tokenizer.js";

function getTokenStyle(token: ThemedToken): CSSProperties {
  const sourceStyle = token.htmlStyle as
    (CSSProperties & { "--shiki-dark"?: string; "--shiki-dark-bg"?: string }) | undefined;
  const lightColor = token.color ?? sourceStyle?.color;
  const darkColor = sourceStyle?.["--shiki-dark"];
  const lightBackground = token.bgColor ?? sourceStyle?.backgroundColor;
  const darkBackground = sourceStyle?.["--shiki-dark-bg"];

  // 项目通过 color-scheme 切换主题，light-dark() 可直接消费 Shiki 的双主题 token。
  return {
    ...sourceStyle,
    backgroundColor:
      lightBackground === undefined || darkBackground === undefined
        ? lightBackground
        : `light-dark(${lightBackground}, ${darkBackground})`,
    color:
      lightColor === undefined || darkColor === undefined
        ? lightColor
        : `light-dark(${lightColor}, ${darkColor})`,
  };
}

const CODE_LINE_HEIGHT_PX = 24;
const CODE_LINE_OVERSCAN = 16;
const CODE_VIEWPORT_INITIAL_RECT = { height: 600, width: 800 };

function useCodePageTokens(
  pages: readonly CodeBlockPage[],
  language: CodeBlockLanguage,
  tokenizeCode: typeof tokenize,
): readonly CodePageTokenState[] {
  const storeRef = useRef<ReturnType<typeof createCodePageTokenStore> | null>(null);
  const [pending] = useState(() => new Map<CodePageTokenState, AbortController>());
  const [, setRevision] = useState(0);
  storeRef.current ??= createCodePageTokenStore();
  const store = storeRef.current;
  const states = store.reconcile(pages, language);

  useEffect(
    () => () => {
      for (const [state, controller] of pending) {
        controller.abort();
        // 严格模式可能使用同一份页面状态重新挂载，允许新一轮加载。
        state.status = "idle";
      }
      pending.clear();
    },
    [pending],
  );

  useEffect(() => {
    for (const [state, controller] of pending) {
      if (store.isCurrent(state)) continue;
      controller.abort();
      pending.delete(state);
    }
    for (const state of states) {
      if (state.status !== "idle" || state.language === "text") continue;
      const controller = new AbortController();
      pending.set(state, controller);
      state.status = "loading";
      void tokenizeCode(state.code, state.language, controller.signal)
        .then((tokenized) => {
          if (controller.signal.aborted || !store.isCurrent(state)) return;
          state.status = "complete";
          state.tokenized = tokenized;
          setRevision((revision) => revision + 1);
        })
        .catch(() => {
          // 高亮失败时保留该页纯文本，并停止重复加载同一个失败任务。
          if (!controller.signal.aborted) state.status = "complete";
        })
        .finally(() => {
          if (pending.get(state) === controller) pending.delete(state);
        });
    }
  }, [pending, states, store, tokenizeCode]);

  return states;
}

export type CodeBlockContentProps = Readonly<{
  highlightedLine?: number | null;
  language: CodeBlockLanguage;
  onHighlightedLineUnavailable?: () => void;
  pages: readonly CodeBlockPage[];
  tokenizeCode: typeof tokenize;
  showLineNumbers?: boolean;
}> &
  HTMLAttributes<HTMLDivElement>;

export function CodeBlockContent({
  className = "",
  highlightedLine = null,
  language,
  onHighlightedLineUnavailable,
  pages,
  tokenizeCode,
  showLineNumbers = false,
  style,
  ...props
}: CodeBlockContentProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageStates = useCodePageTokens(pages, language, tokenizeCode);
  const layout = createCodePageLayout(pageStates.map((state) => state.tokenized));
  const getScrollElement = useCallback(() => scrollRef.current, []);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLSpanElement>({
    // 固定行高只挂载视口与少量预读行，节点数不随源码总行数增长。
    count: layout.lineCount,
    estimateSize: () => CODE_LINE_HEIGHT_PX,
    getScrollElement,
    initialRect: CODE_VIEWPORT_INITIAL_RECT,
    overscan: CODE_LINE_OVERSCAN,
  });

  const targetLine = highlightedLine !== null && highlightedLine > 0 ? highlightedLine : null;
  const targetAvailable = targetLine !== null && targetLine <= layout.lineCount;
  useEffect(() => {
    if (targetLine !== null && !targetAvailable) onHighlightedLineUnavailable?.();
  }, [targetLine, targetAvailable, layout.lineCount, onHighlightedLineUnavailable]);

  useEffect(() => {
    // 找到目标行后只定位一次，用户浏览后续分页时保留当前位置。
    if (targetAvailable) {
      virtualizer.scrollToIndex(targetLine - 1, { align: "center", behavior: "auto" });
    }
  }, [targetAvailable, targetLine, virtualizer]);

  return (
    <div
      className={`relative min-h-0 min-w-0 overflow-auto ${className}`}
      ref={scrollRef}
      // 虚拟行可宽于 pre；背景跟随滚动视口，避免横向滚动后露出外层底色。
      style={{ backgroundColor: "var(--file-background, transparent)", ...style }}
      {...props}
    >
      <pre
        className="relative m-0 min-w-full bg-transparent font-mono text-body-small leading-6 text-foreground"
        style={{
          color: "var(--file-foreground, inherit)",
          height: virtualizer.getTotalSize() + CODE_LINE_HEIGHT_PX,
        }}
      >
        <code>
          {virtualizer.getVirtualItems().map((virtualLine) => {
            const lineIndex = virtualLine.index;
            const tokens = getCodePageLineTokens(layout, lineIndex);
            const lineNumber = lineIndex + 1;
            const highlighted = lineNumber === highlightedLine;
            return (
              <span
                className={`absolute left-0 top-0 min-h-6 w-max min-w-full px-3 ${
                  showLineNumbers ? "grid grid-cols-[4rem_minmax(0,1fr)]" : ""
                } ${highlighted ? "bg-brand-soft text-brand-strong" : ""}`}
                data-code-line={lineNumber}
                data-highlighted={highlighted ? "true" : undefined}
                key={virtualLine.key}
                style={{
                  height: virtualLine.size,
                  transform: `translateY(${String(virtualLine.start + CODE_LINE_HEIGHT_PX / 2)}px)`,
                }}
              >
                {showLineNumbers ? (
                  <span
                    aria-hidden="true"
                    className={`select-none pr-4 text-right ${
                      highlighted ? "text-brand" : "text-muted-foreground"
                    }`}
                  >
                    {lineNumber}
                  </span>
                ) : null}
                <span className="whitespace-pre">
                  {tokens.length === 0
                    ? " "
                    : tokens.map((token, tokenIndex) => {
                        return (
                          <span
                            key={`${String(lineNumber)}-${String(tokenIndex)}`}
                            style={getTokenStyle(token)}
                          >
                            {token.content}
                          </span>
                        );
                      })}
                </span>
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
}
