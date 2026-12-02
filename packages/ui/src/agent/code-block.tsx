import {
  CodeBlock as CodeBlockRoot,
  CodeBlockHeader as CodeHeader,
  CodeBlockTitle as CodeTitle,
  CodeBlockActions as CodeActions,
} from "../core/code-block.js";
import {
  CodeBlockContent as SharedCodeBlockContent,
  type CodeBlockContentProps as SharedCodeBlockContentProps,
} from "./code-block-content.js";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { Check, Copy } from "lucide-react";
import {
  useCallback,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
} from "react";

import { Button } from "../core/button.js";
import type { CodeBlockLanguage } from "./code-languages.js";
import type { CodeBlockPage } from "./code-block-pages.js";
import { tokenizeCode } from "./code-tokenizer.js";

export type { CodeBlockLanguage } from "./code-languages.js";

type CodeBlockContextValue = Readonly<{
  getCode: () => string;
}>;

const CodeBlockContext = createContext<CodeBlockContextValue | null>(null);
export type CodeBlockContentProps = Omit<SharedCodeBlockContentProps, "tokenizeCode" | "pages"> &
  Readonly<{ code?: string; pages?: readonly CodeBlockPage[] }>;

export function CodeBlockContent({ code, pages, ...props }: CodeBlockContentProps) {
  const resolvedPages = useMemo(() => pages ?? [{ code: code ?? "", key: "code" }], [code, pages]);
  return <SharedCodeBlockContent {...props} pages={resolvedPages} tokenizeCode={tokenizeCode} />;
}

export type CodeBlockProps = HTMLAttributes<HTMLDivElement> &
  Readonly<{
    code?: string;
    highlightedLine?: number | null;
    language: CodeBlockLanguage;
    onHighlightedLineUnavailable?: () => void;
    pages?: readonly CodeBlockPage[];
    showLineNumbers?: boolean;
  }>;

export function CodeBlock({
  children,
  className = "",
  code,
  highlightedLine = null,
  language,
  onHighlightedLineUnavailable,
  pages,
  showLineNumbers = false,
  style,
  ...props
}: CodeBlockProps) {
  const resolvedPages = useMemo<readonly CodeBlockPage[]>(
    () => pages ?? [{ code: code ?? "", key: "code" }],
    [code, pages],
  );
  const getCode = useCallback(
    () => resolvedPages.map((page) => page.code).join(""),
    [resolvedPages],
  );
  const contextValue = useMemo(() => ({ getCode }), [getCode]);
  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockRoot
        className={`bg-raised ${className}`}
        data-language={language}
        style={{ containIntrinsicSize: "auto 200px", contentVisibility: "auto", ...style }}
        {...props}
      >
        {children}
        <CodeBlockContent
          highlightedLine={highlightedLine}
          language={language}
          {...(onHighlightedLineUnavailable === undefined ? {} : { onHighlightedLineUnavailable })}
          pages={resolvedPages}
          showLineNumbers={showLineNumbers}
        />
      </CodeBlockRoot>
    </CodeBlockContext.Provider>
  );
}

export type CodeBlockHeaderProps = HTMLAttributes<HTMLDivElement>;

export function CodeBlockHeader({ className = "", ...props }: CodeBlockHeaderProps) {
  return <CodeHeader className={`min-h-8 ${className}`} {...props} />;
}

export type CodeBlockTitleProps = HTMLAttributes<HTMLDivElement>;

export function CodeBlockTitle({ className = "", ...props }: CodeBlockTitleProps) {
  return <CodeTitle className={`flex items-center gap-2 ${className}`} {...props} />;
}

export type CodeBlockFilenameProps = HTMLAttributes<HTMLSpanElement>;

export function CodeBlockFilename({ className = "", ...props }: CodeBlockFilenameProps) {
  return <span className={`truncate font-mono ${className}`} {...props} />;
}

export type CodeBlockActionsProps = HTMLAttributes<HTMLDivElement>;

export function CodeBlockActions({ className = "", ...props }: CodeBlockActionsProps) {
  return <CodeActions className={className} {...props} />;
}

export type CodeBlockCopyButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onError"> & {
  getText?: () => string;
  labels: Readonly<{ copy: string; copied: string }>;
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export function CodeBlockCopyButton({
  children,
  className = "",
  onClick,
  onCopy,
  getText,
  labels,
  onError,
  timeout = 2_000,
  ...props
}: CodeBlockCopyButtonProps) {
  const context = useContext(CodeBlockContext);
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

  const copyCode = async () => {
    try {
      await writeClipboardText(getText?.() ?? context?.getCode() ?? "");
      setCopied(true);
      onCopy?.();
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = setTimeout(() => {
        setCopied(false);
      }, timeout);
    } catch (error) {
      onError?.(error instanceof Error ? error : new Error("Unable to copy code"));
    }
  };

  return (
    <Button
      variant="ghost"
      aria-label={copied ? labels.copied : labels.copy}
      className={`agent-pressable grid size-7 shrink-0 place-items-center rounded-control transition-colors hover:bg-control-hover ${copied ? "text-task-completed hover:text-task-completed" : "text-muted-foreground hover:text-foreground"} ${className}`}
      data-copied={copied ? "true" : "false"}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          void copyCode();
        }
      }}
      type="button"
      {...props}
    >
      {children ?? (
        <span className="agent-submit-icon" key={copied ? "copied" : "copy"}>
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
        </span>
      )}
    </Button>
  );
}
