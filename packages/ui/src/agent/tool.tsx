import { cn } from "../lib/utils.js";
import { TraceStatusIcon, type TraceStatus } from "../core/trace-status.js";
import { Wrench } from "lucide-react";
import {
  isValidElement,
  useContext,
  useState,
  type ComponentProps,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
} from "../core/trace.js";
import { CodeBlock, CodeBlockContent } from "../core/code-block.js";
import { useAgentTranslation } from "./locale.js";
import { Shimmer } from "./shimmer.js";
import { renderAcpToolContent } from "./acp-tool-content.js";
import {
  OperationDetailsContext,
  ToolDetails,
  ToolDetailsContent,
  ToolDetailsTrigger,
  useToolDetails,
} from "./tool-details.js";
export type ToolState =
  | "approval-requested"
  | "approval-responded"
  | "input-available"
  | "input-streaming"
  | "output-available"
  | "output-denied"
  | "output-error";
export function Tool({
  children,
  defaultOpen = false,
  isStreaming,
  className,
  ...props
}: ComponentProps<"div"> & { defaultOpen?: boolean; isStreaming?: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
  const presentation = useContext(OperationDetailsContext);
  if (presentation) {
    return (
      <ToolDetails className={className} presentation={presentation} {...props}>
        {children}
      </ToolDetails>
    );
  }
  return (
    <Trace className={className}>
      <TraceCollapsible
        {...(isStreaming === undefined
          ? { defaultOpen }
          : { open: userOpen ?? isStreaming, onOpenChange: setUserOpen })}
        {...props}
      >
        {children}
      </TraceCollapsible>
    </Trace>
  );
}
const statusKeys: Record<ToolState, string> = {
  "approval-requested": "waitingApproval",
  "approval-responded": "responded",
  "input-available": "running",
  "input-streaming": "running",
  "output-available": "completed",
  "output-denied": "denied",
  "output-error": "error",
};
export function ToolHeader({
  duration,
  icon,
  state,
  title,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & {
  duration?: ReactNode;
  icon?: ReactNode;
  state?: ToolState;
  title: string;
}) {
  const { t } = useAgentTranslation();
  const details = useToolDetails();
  const Trigger = details ? ToolDetailsTrigger : TraceCollapsibleTrigger;
  const status =
    state === "output-error"
      ? "error"
      : state === "input-available" || state === "input-streaming"
        ? "running"
        : state === "approval-requested"
          ? "pending"
          : undefined;
  const iconStatus: TraceStatus | undefined =
    state === "output-available"
      ? "completed"
      : state === "output-denied"
        ? "denied"
        : state === "approval-requested"
          ? "waiting"
          : state === "approval-responded"
            ? "responded"
            : status;
  const accessibleLabel =
    state === undefined ? title : `${t(`agentComponents.status.${statusKeys[state]}`)} · ${title}`;
  return (
    <Trigger
      aria-label={accessibleLabel}
      className={className}
      {...props}
      onClick={(event) => {
        details?.setTitle(title);
        props.onClick?.(event);
      }}
    >
      <TraceLine {...(status === undefined ? {} : { status })}>
        <TraceIcon>
          <TraceStatusIcon status={iconStatus} fallback={icon ?? <Wrench />} />
        </TraceIcon>
        <Shimmer as={TraceTitle} active={status === "running"}>
          {title}
        </Shimmer>
        {duration === undefined ? null : <TraceDescription>{duration}</TraceDescription>}
      </TraceLine>
    </Trigger>
  );
}
export function ToolBody({
  children,
  followOutput = false,
}: {
  children: ReactNode;
  followOutput?: boolean;
}) {
  const details = useToolDetails();
  if (details)
    return <ToolDetailsContent followOutput={followOutput}>{children}</ToolDetailsContent>;
  // Radix Presence 在退出动画结束后卸载详情，关闭期间仍保留可完成的过渡。
  return <TraceCollapsibleContent>{children}</TraceCollapsibleContent>;
}
export function ToolContent({
  className,
  followOutput,
  ...props
}: HTMLAttributes<HTMLDivElement> & { followOutput?: boolean }) {
  return (
    <ToolBody followOutput={followOutput ?? false}>
      <div className={cn("space-y-3", className)} {...props} />
    </ToolBody>
  );
}
function formatJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
export type ToolInputProps = HTMLAttributes<HTMLDivElement> & { input: unknown };
export function ToolInput({ input, ...props }: ToolInputProps) {
  const { t } = useAgentTranslation();
  return (
    <div {...props}>
      <span className="mb-1 block text-label">{t("agentComponents.toolInput")}</span>
      <CodeBlock size="sm" data-language="json">
        <CodeBlockContent wrap className="max-h-80">
          {formatJson(input)}
        </CodeBlockContent>
      </CodeBlock>
    </div>
  );
}
export type ToolOutputProps = HTMLAttributes<HTMLDivElement> & {
  errorText: string | undefined;
  output: unknown;
};
function commandLog(output: unknown): string | null {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return null;
  const { output: text, exit_code: exitCode } = output as Record<string, unknown>;
  // 仅识别 Antigravity 的完整日志包装。含其他字段的结果继续显示 JSON，保留工具元数据。
  return typeof text === "string" &&
    typeof exitCode === "number" &&
    Number.isInteger(exitCode) &&
    Object.keys(output).length === 2
    ? `exit_code: ${String(exitCode)}\n\n${text}`
    : null;
}

export function ToolOutput({ errorText, output, ...props }: ToolOutputProps) {
  const { t } = useAgentTranslation();
  if (output === undefined && errorText === undefined) return null;
  // 内容仍由现有快照和增量提供；展开工具详情时就地展示，不解析 JSON 字符串或请求资源正文。
  const content =
    errorText === undefined
      ? isValidElement(output)
        ? output
        : renderAcpToolContent(output)
      : null;
  const log = errorText === undefined ? commandLog(output) : null;
  return (
    <div {...props}>
      <span className="mb-1 block text-label">
        {t(errorText === undefined ? "agentComponents.toolResult" : "agentComponents.toolError")}
      </span>
      {content ?? (
        <CodeBlock
          size="sm"
          data-language={log === null ? "json" : "text"}
          variant={errorText === undefined ? "default" : "destructive"}
        >
          <CodeBlockContent wrap className="max-h-96">
            {errorText ?? log ?? formatJson(output)}
          </CodeBlockContent>
        </CodeBlock>
      )}
    </div>
  );
}
