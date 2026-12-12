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
    wrapLabel?: boolean;
  }>;

/** 默认使用胶囊样式，项目快捷建议使用小圆角按钮。点击仅回传完整提示词。 */
export function Suggestion({
  children,
  className,
  compact = false,
  icon,
  label,
  onClick,
  suggestion,
  type = "button",
  wrapLabel = false,
  ...props
}: SuggestionProps) {
  return (
    <Button
      className={cn(
        "agent-suggestion border border-separator bg-panel text-label font-medium text-muted-foreground hover:border-separator-strong hover:bg-control-hover hover:text-foreground",
        compact ? "min-w-0 select-none" : "max-w-full shadow-sm",
        className,
      )}
      contentAlign={compact ? "start" : "center"}
      data-compact={compact || undefined}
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
      <span className={wrapLabel ? "min-w-0 whitespace-normal wrap-anywhere" : "truncate"}>
        {children ?? label ?? suggestion}
      </span>
    </Button>
  );
}
