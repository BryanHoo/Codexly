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
    compact?: boolean;
    icon?: ReactNode;
    label?: string;
    onClick?: (suggestion: string) => void;
    suggestion: string;
  }>;

/** 默认使用胶囊样式，项目快捷建议使用等宽的小圆角按钮。点击仅回传完整提示词。 */
export function Suggestion({
  children,
  className,
  compact = false,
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
        "agent-suggestion border border-separator bg-panel text-label font-medium text-muted-foreground hover:border-separator-strong hover:bg-control-hover hover:text-foreground",
        compact
          ? "h-7 min-h-7 w-28 justify-start rounded-control px-2 py-0 text-left"
          : "h-auto min-h-8 max-w-full rounded-pill px-3 py-1.5 shadow-sm",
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
