import { TooltipLabel } from "../core/tooltip.js";
import Anser from "anser";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { Check, Copy, Terminal as TerminalIcon } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
} from "react";

import { useAgentTranslation } from "./locale.js";
import { Shimmer } from "./shimmer.js";
import { Trace, TraceLine, TraceIcon, TraceTitle } from "../core/trace.js";
import {
  CodeBlock,
  CodeBlockHeader,
  CodeBlockContent,
  CodeBlockActions,
} from "../core/code-block.js";
import { materializeChunkedText, type ChunkedText } from "./terminal-text.js";
import { Button, type ButtonProps } from "../core/button.js";
import { createIncrementalAnsiParser } from "./terminal-ansi.js";

type TerminalOutput = string | ChunkedText;

type TerminalContextValue = Readonly<{
  autoScroll: boolean;
  isStreaming: boolean;
  output: TerminalOutput;
}>;

const TerminalContext = createContext<TerminalContextValue | null>(null);

function toAnsiStyle(entry: Anser.AnserJsonEntry): CSSProperties {
  const decorations = new Set(entry.decorations);
  const foreground = entry.fg_truecolor || entry.fg;
  const background = entry.bg_truecolor || entry.bg;
  const reversed = decorations.has("reverse");
  const effectiveForeground = reversed ? background : foreground;
  const effectiveBackground = reversed ? foreground : background;
  const textDecorations = [
    decorations.has("underline") ? "underline" : null,
    decorations.has("strikethrough") ? "line-through" : null,
  ].filter((value): value is string => value !== null);

  return {
    ...(effectiveBackground ? { backgroundColor: `rgb(${effectiveBackground})` } : {}),
    ...(effectiveForeground ? { color: `rgb(${effectiveForeground})` } : {}),
    ...(decorations.has("bold") ? { fontWeight: 700 } : {}),
    ...(decorations.has("dim") ? { opacity: 0.5 } : {}),
    ...(decorations.has("hidden") ? { visibility: "hidden" } : {}),
    ...(decorations.has("italic") ? { fontStyle: "italic" } : {}),
    ...(textDecorations.length > 0 ? { textDecorationLine: textDecorations.join(" ") } : {}),
  };
}

function AnsiOutput({ output }: Readonly<{ output: TerminalOutput }>) {
  const incrementalParserRef = useRef(createIncrementalAnsiParser());
  const entries = useMemo(() => {
    if (typeof output === "string") {
      return Anser.ansiToJson(output, { remove_empty: true });
    }
    return incrementalParserRef.current.parse(output.chunks, output.startIndex);
  }, [output]);

  return (
    <span className="whitespace-pre-wrap break-words">
      {entries.map((entry, index) => {
        // 只把 ANSI SGR 转成 React 样式节点，绝不调用解析器的 linkify/HTML 接口。
        const style = toAnsiStyle(entry);
        return Object.keys(style).length === 0 ? (
          entry.content
        ) : (
          <span key={`${index.toString()}:${entry.content.length.toString()}`} style={style}>
            {entry.content}
          </span>
        );
      })}
    </span>
  );
}

function useTerminalContext(): TerminalContextValue {
  const context = useContext(TerminalContext);
  if (context === null) {
    throw new Error("Terminal components must be rendered inside Terminal");
  }
  return context;
}

export type TerminalProps = HTMLAttributes<HTMLDivElement> & {
  autoScroll?: boolean;
  isStreaming?: boolean;
  output: TerminalOutput;
};

export function Terminal({
  autoScroll = true,
  children,
  className = "",
  isStreaming = false,
  output,
  ...props
}: TerminalProps) {
  const contextValue = useMemo(
    () => ({ autoScroll, isStreaming, output }),
    [autoScroll, isStreaming, output],
  );

  return (
    <TerminalContext.Provider value={contextValue}>
      <Trace>
        <CodeBlock
          size="sm"
          className={`mb-2 bg-control ${className}`}
          data-slot="terminal"
          data-streaming={isStreaming}
          data-terminal=""
          {...props}
        >
          {children}
        </CodeBlock>
      </Trace>
    </TerminalContext.Provider>
  );
}

export type TerminalHeaderProps = HTMLAttributes<HTMLDivElement>;

export function TerminalHeader({ className = "", ...props }: TerminalHeaderProps) {
  return <CodeBlockHeader className={className} data-slot="terminal-header" {...props} />;
}

export type TerminalTitleProps = HTMLAttributes<HTMLDivElement>;

export function TerminalTitle({ children, className, ...props }: TerminalTitleProps) {
  const { isStreaming } = useTerminalContext();
  return (
    <TraceLine status={isStreaming ? "running" : undefined} className={className} {...props}>
      <TraceIcon>
        <TerminalIcon />
      </TraceIcon>
      <Shimmer as={TraceTitle} active={isStreaming}>
        {children}
      </Shimmer>
    </TraceLine>
  );
}

export type TerminalActionsProps = HTMLAttributes<HTMLDivElement>;

export function TerminalActions({ className = "", ...props }: TerminalActionsProps) {
  return <CodeBlockActions className={className} data-slot="terminal-actions" {...props} />;
}

export type TerminalCopyButtonProps = Omit<ButtonProps, "onError"> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export function TerminalCopyButton({
  children,
  className = "",
  onClick,
  onCopy,
  onError,
  timeout = 2_000,
  ...props
}: TerminalCopyButtonProps) {
  const { output } = useTerminalContext();
  const { t } = useAgentTranslation();
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    },
    [],
  );

  const copyOutput = async () => {
    try {
      // 历史输出只允许复制，不提供清空或编辑入口。
      await writeClipboardText(materializeChunkedText(output));
      setCopied(true);
      onCopy?.();
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = setTimeout(() => {
        setCopied(false);
      }, timeout);
    } catch (error) {
      onError?.(error instanceof Error ? error : new Error("Unable to copy terminal output"));
    }
  };

  return (
    <TooltipLabel tip={copied ? t("agentComponents.copied") : t("agentComponents.copyOutput")}>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={copied ? t("agentComponents.copiedOutput") : t("agentComponents.copyOutput")}
        className={`text-muted-foreground hover:bg-control-hover hover:text-foreground ${className}`}
        data-slot="terminal-copy-button"
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) {
            void copyOutput();
          }
        }}
        type="button"
        {...props}
      >
        {children ??
          (copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          ))}
      </Button>
    </TooltipLabel>
  );
}

export type TerminalContentProps = HTMLAttributes<HTMLDivElement>;

const terminalBottomThreshold = 8;

function isTerminalAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= terminalBottomThreshold;
}

export function TerminalContent({
  children,
  className = "",
  onScroll,
  ...props
}: TerminalContentProps) {
  const { autoScroll, isStreaming, output } = useTerminalContext();
  const { t } = useAgentTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const followsOutputRef = useRef(true);
  const outputRevision = typeof output === "string" ? output : output.version;

  useEffect(() => {
    if (!autoScroll) return;
    // 独立详情解除内部日志高度限制，滚动状态必须监听承载整段详情的正文容器。
    // 只注册原生被动监听，不逐帧触发 React 更新；卸载详情时同步释放。
    const detailBody = contentRef.current?.closest<HTMLElement>("[data-operation-detail-body]");
    if (!detailBody) return;
    const onDetailScroll = () => {
      followsOutputRef.current = isTerminalAtBottom(detailBody);
    };
    detailBody.addEventListener("scroll", onDetailScroll, { passive: true });
    return () => {
      detailBody.removeEventListener("scroll", onDetailScroll);
    };
  }, [autoScroll]);

  useEffect(() => {
    if (!autoScroll || !followsOutputRef.current) {
      return;
    }
    const content = contentRef.current;
    if (content !== null) {
      // 仅在用户仍位于底部时跟随增量，避免打断历史输出阅读。
      const scrollHost = content.closest<HTMLElement>("[data-operation-detail-body]") ?? content;
      scrollHost.scrollTop = scrollHost.scrollHeight;
    }
  }, [autoScroll, outputRevision]);

  return (
    <div
      aria-busy={isStreaming}
      aria-live={isStreaming ? "polite" : "off"}
      className={`max-h-96 overflow-auto overscroll-contain p-3 font-mono text-meta leading-5 ${className}`}
      data-slot="terminal-content"
      onScroll={(event) => {
        onScroll?.(event);
        if (!event.defaultPrevented) {
          followsOutputRef.current = isTerminalAtBottom(event.currentTarget);
        }
      }}
      ref={contentRef}
      {...props}
    >
      <CodeBlockContent wrap className="m-0 p-0 font-inherit">
        <AnsiOutput output={output} />
        {isStreaming ? (
          <span
            aria-label={t("agentComponents.streamingOutput")}
            className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-foreground align-middle"
            role="status"
          />
        ) : null}
      </CodeBlockContent>
      {children}
    </div>
  );
}
