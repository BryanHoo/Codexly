import { Check, ChevronLeft, ChevronRight, Copy } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";

import {
  Message as MessageRoot,
  MessageContent as MessageBody,
  MessageFooter,
} from "../core/message.js";
import { Bubble, BubbleContent } from "../core/bubble.js";
import { cn } from "../lib/utils.js";
import { useConversationPrompt } from "./conversation-sticky-prompt.js";

import { Button } from "../core/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../core/tooltip.js";

export type MessageFileReference = Readonly<{
  lineNumber: number | null;
  path: string;
  lookup?: true;
}>;

export type MessageFileReferenceOpenMode = "containing-folder" | "popup" | "system-default";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: "assistant" | "system" | "user";
};

const MessageRoleContext = createContext<MessageProps["from"]>("assistant");

export function useMessageRole(): MessageProps["from"] {
  return useContext(MessageRoleContext);
}

export function Message({ className, from, ...props }: MessageProps) {
  const ref = useRef<HTMLDivElement>(null);
  useConversationPrompt(ref, from === "user");
  return (
    <MessageRoleContext.Provider value={from}>
      <MessageRoot
        ref={ref}
        align={from === "user" ? "end" : "start"}
        data-role={from}
        className={cn("flex-col", from === "user" ? "items-end" : "items-start", className)}
        {...props}
      />
    </MessageRoleContext.Provider>
  );
}

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export function MessageContent({ children, className, ...props }: MessageContentProps) {
  const from = useContext(MessageRoleContext);
  return (
    <MessageBody className={cn("text-body leading-6 text-foreground", className)} {...props}>
      {from === "user" ? (
        <Bubble align="end" variant="muted" className="max-w-[var(--ui-layout-message-width)]">
          <BubbleContent className="px-3.5 py-2.5 text-body leading-6">{children}</BubbleContent>
        </Bubble>
      ) : (
        children
      )}
    </MessageBody>
  );
}

export type MessageActionsProps = ComponentProps<"div">;

export function MessageActions({ className = "", ...props }: MessageActionsProps) {
  return <MessageFooter className={cn("gap-1 px-0", className)} {...props} />;
}

export type MessageActionProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label?: string;
  tooltip?: string;
};

const SharedActionTooltip = createContext(false);

/** 同一会话同时只显示一个操作提示，避免每条历史消息都保留多套浮层状态。 */
export function MessageActionTooltips({ children }: { children: ReactNode }) {
  return (
    <SharedActionTooltip.Provider value>
      <Tooltip>
        {({ payload }) => (
          <>
            {children}
            {typeof payload === "string" ? <TooltipContent>{payload}</TooltipContent> : null}
          </>
        )}
      </Tooltip>
    </SharedActionTooltip.Provider>
  );
}

export function MessageAction({
  className = "",
  label,
  tooltip,
  type = "button",
  ...props
}: MessageActionProps) {
  const shared = useContext(SharedActionTooltip);
  const button = (
    <Button
      variant="ghost"
      aria-label={label ?? tooltip}
      className={`agent-pressable grid size-7 place-items-center rounded-control text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground ${className}`}
      type={type}
      {...props}
    />
  );
  if (!tooltip) return button;
  const trigger = <TooltipTrigger render={button} payload={tooltip} />;
  return shared ? (
    trigger
  ) : (
    <Tooltip>
      {trigger}
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export type MessageCopyActionProps = Omit<MessageActionProps, "children" | "onClick" | "onCopy"> &
  Readonly<{
    copiedLabel: string;
    copyLabel: string;
    onCopy: () => Promise<boolean | undefined> | boolean | undefined;
    timeout?: number;
  }>;

/** 两端共用的消息复制按钮：复制成功后原地短暂切换为完成对勾，给出清晰空间反馈。 */
export function MessageCopyAction({
  className = "",
  copiedLabel,
  copyLabel,
  onCopy,
  timeout = 2_000,
  ...props
}: MessageCopyActionProps) {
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

  const handleClick = async () => {
    const result = await onCopy();
    if (result === false) {
      return;
    }
    setCopied(true);
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      setCopied(false);
    }, timeout);
  };

  const activeLabel = copied ? copiedLabel : copyLabel;
  return (
    <MessageAction
      {...props}
      className={cn(copied && "text-task-completed hover:text-task-completed", className)}
      data-copied={copied ? "true" : "false"}
      label={activeLabel}
      onClick={() => {
        void handleClick();
      }}
      tooltip={activeLabel}
    >
      <span className="agent-submit-icon" key={copied ? "copied" : "copy"}>
        {copied ? (
          <Check className="size-3.5" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
      </span>
    </MessageAction>
  );
}

type MessageBranchContextValue = Readonly<{
  branches: ReactElement[];
  currentBranch: number;
  goToNext: () => void;
  goToPrevious: () => void;
  setBranches: (branches: ReactElement[]) => void;
  totalBranches: number;
}>;

const MessageBranchContext = createContext<MessageBranchContextValue | null>(null);

function useMessageBranch(): MessageBranchContextValue {
  const context = useContext(MessageBranchContext);

  if (context === null) {
    throw new Error("MessageBranch components must be used within MessageBranch");
  }

  return context;
}

export type MessageBranchProps = HTMLAttributes<HTMLDivElement> & {
  defaultBranch?: number;
  onBranchChange?: (branchIndex: number) => void;
};

export function MessageBranch({
  className = "",
  defaultBranch = 0,
  onBranchChange,
  ...props
}: MessageBranchProps) {
  const [currentBranch, setCurrentBranch] = useState(defaultBranch);
  const [branches, setBranches] = useState<ReactElement[]>([]);

  const handleBranchChange = useCallback(
    (nextBranch: number) => {
      setCurrentBranch(nextBranch);
      onBranchChange?.(nextBranch);
    },
    [onBranchChange],
  );

  const goToPrevious = useCallback(() => {
    const previousBranch = currentBranch > 0 ? currentBranch - 1 : branches.length - 1;
    handleBranchChange(previousBranch);
  }, [branches.length, currentBranch, handleBranchChange]);

  const goToNext = useCallback(() => {
    const nextBranch = currentBranch < branches.length - 1 ? currentBranch + 1 : 0;
    handleBranchChange(nextBranch);
  }, [branches.length, currentBranch, handleBranchChange]);

  const contextValue = useMemo<MessageBranchContextValue>(
    () => ({
      branches,
      currentBranch,
      goToNext,
      goToPrevious,
      setBranches,
      totalBranches: branches.length,
    }),
    [branches, currentBranch, goToNext, goToPrevious],
  );

  return (
    <MessageBranchContext.Provider value={contextValue}>
      <div className={`grid w-full gap-2 [&>div]:pb-0 ${className}`} {...props} />
    </MessageBranchContext.Provider>
  );
}

export type MessageBranchContentProps = HTMLAttributes<HTMLDivElement>;

export function MessageBranchContent({ children, ...props }: MessageBranchContentProps) {
  const { branches, currentBranch, setBranches } = useMessageBranch();
  const branchElements = useMemo(
    () => (Array.isArray(children) ? children : [children]) as ReactElement[],
    [children],
  );

  useEffect(() => {
    // 分支内容由调用方声明，只有数量变化时才同步选择器需要的元数据。
    if (branches.length !== branchElements.length) {
      setBranches(branchElements);
    }
  }, [branchElements, branches.length, setBranches]);

  return branchElements.map((branch, branchIndex) => (
    <div
      className={`grid gap-2 overflow-hidden [&>div]:pb-0 ${
        branchIndex === currentBranch ? "block" : "hidden"
      }`}
      key={branch.key ?? branchIndex}
      {...props}
    >
      {branch}
    </div>
  ));
}

export type MessageBranchSelectorProps = HTMLAttributes<HTMLDivElement>;

export function MessageBranchSelector({ className = "", ...props }: MessageBranchSelectorProps) {
  const { totalBranches } = useMessageBranch();

  if (totalBranches <= 1) {
    return null;
  }

  return <div className={`flex items-center gap-0.5 ${className}`} {...props} />;
}

export type MessageBranchPreviousProps = ButtonHTMLAttributes<HTMLButtonElement>;

export function MessageBranchPrevious({
  children,
  className = "",
  ...props
}: MessageBranchPreviousProps) {
  const { goToPrevious, totalBranches } = useMessageBranch();

  return (
    <Button
      variant="ghost"
      className={`grid size-7 place-items-center rounded-control text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 ${className}`}
      disabled={totalBranches <= 1}
      onClick={goToPrevious}
      type="button"
      {...props}
    >
      {children ?? <ChevronLeft className="size-3.5" aria-hidden="true" />}
    </Button>
  );
}

export type MessageBranchNextProps = ButtonHTMLAttributes<HTMLButtonElement>;

export function MessageBranchNext({ children, className = "", ...props }: MessageBranchNextProps) {
  const { goToNext, totalBranches } = useMessageBranch();

  return (
    <Button
      variant="ghost"
      className={`grid size-7 place-items-center rounded-control text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 ${className}`}
      disabled={totalBranches <= 1}
      onClick={goToNext}
      type="button"
      {...props}
    >
      {children ?? <ChevronRight className="size-3.5" aria-hidden="true" />}
    </Button>
  );
}

export type MessageBranchPageProps = HTMLAttributes<HTMLSpanElement>;

export function MessageBranchPage({ className = "", ...props }: MessageBranchPageProps) {
  const { currentBranch, totalBranches } = useMessageBranch();

  return (
    <span className={`px-1 text-label text-muted-foreground ${className}`} {...props}>
      {currentBranch + 1} / {totalBranches}
    </span>
  );
}

export type MessageToolbarProps = ComponentProps<"div">;

export function MessageToolbar({ className = "", ...props }: MessageToolbarProps) {
  return (
    <div
      className={`mt-4 flex w-full items-center justify-between gap-4 ${className}`}
      {...props}
    />
  );
}
