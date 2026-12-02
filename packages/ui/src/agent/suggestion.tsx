import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import { Button } from "../core/button.js";
import { cn } from "../lib/utils.js";

export type SuggestionsProps = HTMLAttributes<HTMLDivElement> &
  Readonly<{
    label: string;
  }>;

/** 对齐 shadcn/ui AI Elements Suggestions：窄屏自然换行、桌面居中排布，避免横向滚动溢出。 */
export function Suggestions({ children, className, label, ...props }: SuggestionsProps) {
  return (
    <div
      aria-label={label}
      className={cn(
        "agent-suggestions flex max-w-full flex-wrap items-center justify-center gap-2",
        className,
      )}
      data-slot="suggestions"
      role="group"
      {...props}
    >
      {children}
    </div>
  );
}

export type SuggestionProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> &
  Readonly<{
    icon?: ReactNode;
    label?: string;
    onClick?: (suggestion: string) => void;
    suggestion: string;
  }>;

/** 对齐 shadcn/ui AI Elements Suggestion：轻描边胶囊芯片，点击回传完整提示词但不自动发送。 */
export function Suggestion({
  children,
  className,
  icon,
  label,
  onClick,
  suggestion,
  type = "button",
  ...props
}: SuggestionProps) {
  return (
    <Button
      className={cn(
        "agent-suggestion h-auto min-h-8 max-w-full rounded-pill border border-separator bg-panel px-3 py-1.5 text-label font-medium text-muted-foreground shadow-sm hover:border-separator-strong hover:bg-control-hover hover:text-foreground",
        className,
      )}
      data-slot="suggestion"
      onClick={() => {
        onClick?.(suggestion);
      }}
      size="sm"
      type={type}
      variant="outline"
      {...props}
    >
      {icon === undefined ? null : (
        <span aria-hidden="true" className="shrink-0 text-subtle-foreground">
          {icon}
        </span>
      )}
      <span className="truncate">{children ?? label ?? suggestion}</span>
    </Button>
  );
}
