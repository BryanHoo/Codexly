import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Button } from "./button.js";
import { QuestionnaireCard, QuestionnaireHeader } from "./questionnaire.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";
import { cn } from "../lib/utils.js";

/** Agent 问答共用卡片外观和折叠状态，题目与提交仍由各自的协议处理。 */
export function AsyncQuestionnaireCard({
  title,
  label = title,
  collapse,
  expand,
  close,
  className,
  headerActions,
  showTooltips = false,
  children,
}: Readonly<{
  title: string;
  label?: string;
  collapse: string;
  expand: string;
  close?:
    | Readonly<{
        label: string;
        disabled?: boolean;
        onClick: () => void;
        resetCollapse?: boolean;
      }>
    | undefined;
  className?: string;
  headerActions?: ReactNode;
  showTooltips?: boolean;
  children: ReactNode;
}>) {
  const id = useId();
  const [collapsed, setCollapsed] = useState(false);
  return (
    <QuestionnaireCard aria-label={label} className={cn("px-2.5 pb-1.5", className)}>
      <div className="flex min-w-0 items-center gap-1 pt-1.5 pb-0.5">
        <QuestionnaireHeader className="flex-1">{title}</QuestionnaireHeader>
        {headerActions}
        <ActionTooltip label={collapsed ? expand : collapse} enabled={showTooltips}>
          <Button
            type="button"
            variant="ghost"
            size="icon-toolbar"
            aria-label={collapsed ? expand : collapse}
            aria-controls={id}
            aria-expanded={!collapsed}
            onClick={() => {
              setCollapsed((value) => !value);
            }}
          >
            {collapsed ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          </Button>
        </ActionTooltip>
        {close ? (
          <ActionTooltip label={close.label} enabled={showTooltips}>
            <Button
              type="button"
              variant="ghost"
              size="icon-toolbar"
              aria-label={close.label}
              disabled={close.disabled}
              onClick={() => {
                close.onClick();
                if (close.resetCollapse) setCollapsed(false);
              }}
            >
              <X aria-hidden="true" />
            </Button>
          </ActionTooltip>
        ) : null}
      </div>
      <div id={id} hidden={collapsed} className="py-0.5">
        {children}
      </div>
    </QuestionnaireCard>
  );
}

function ActionTooltip({
  label,
  enabled,
  children,
}: Readonly<{
  label: string;
  enabled: boolean;
  children: ReactNode;
}>) {
  return enabled ? (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ) : (
    children
  );
}
