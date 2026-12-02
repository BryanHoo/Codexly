import type { ComponentType, ReactNode } from "react";
import type { AgentFileChange } from "../../diff/file-change.js";
import type { MessageFileReference } from "../../../shared/components/agent/message.js";
import {
  EmptyTimeline as SharedEmptyTimeline,
  type EmptyTimelineSuggestion,
} from "@codexly/ui/agent/empty-timeline";
import { Subagent as SharedSubagent } from "@codexly/ui/agent/subagent";
import { withAgentLocale } from "../../../shared/components/agent/with-agent-locale.js";
import { TraceStatusIcon } from "@codexly/ui/core/trace-status";
import {
  formatTurnProcessingDuration,
  type TurnProcessingTiming,
} from "@codexly/frontend-core/turn-processing-time";
import { useTurnProcessingTime } from "@codexly/ui/agent/use-turn-processing-time";
import { ToolDuration } from "@codexly/ui/agent/tool-duration";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type AgentItem,
  type AgentItemStatus,
  type AgentTurn,
  type Project,
} from "@codexly/protocol";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { ChevronRight, GitFork } from "lucide-react";
import { useRef, useState } from "react";
import { v4 as createUuid } from "uuid";

import { i18n } from "../../../i18n/i18n.js";
import { createAsyncActionLock } from "../../../shared/utils/async-action-lock.js";
import {
  notifyActionError,
  notifyActionSuccess,
} from "../../notifications/action-notifications.js";

import {
  MessageAction,
  MessageActions,
  MessageCopyAction,
} from "../../../shared/components/agent/message.js";
import type { TaskStatus } from "../../../shared/components/agent/task.js";
import type { ToolState } from "../../../shared/components/agent/tool.js";
import type { ForkTaskAction } from "./task-timeline-contracts.js";
import {
  formatSubagentOperationSummary,
  getSubagentOperationTitle,
  resolveSubagentOperationStatus,
  type SubagentOperation,
} from "./subagent.js";

export { ToolDuration, formatToolDuration } from "@codexly/ui/agent/tool-duration";

function resolveEmptySuggestions(isTemporary: boolean): readonly EmptyTimelineSuggestion[] {
  if (isTemporary) {
    return [
      {
        id: "explain",
        kind: "explain",
        label: i18n.t("timeline.emptySuggestions.temporary.explainLabel", { ns: "conversation" }),
        prompt: i18n.t("timeline.emptySuggestions.temporary.explainPrompt", { ns: "conversation" }),
      },
      {
        id: "refactor",
        kind: "refactor",
        label: i18n.t("timeline.emptySuggestions.temporary.refactorLabel", { ns: "conversation" }),
        prompt: i18n.t("timeline.emptySuggestions.temporary.refactorPrompt", {
          ns: "conversation",
        }),
      },
      {
        id: "plan",
        kind: "plan",
        label: i18n.t("timeline.emptySuggestions.temporary.planLabel", { ns: "conversation" }),
        prompt: i18n.t("timeline.emptySuggestions.temporary.planPrompt", { ns: "conversation" }),
      },
      {
        id: "test",
        kind: "test",
        label: i18n.t("timeline.emptySuggestions.temporary.testLabel", { ns: "conversation" }),
        prompt: i18n.t("timeline.emptySuggestions.temporary.testPrompt", { ns: "conversation" }),
      },
    ];
  }
  return [
    {
      id: "architecture",
      kind: "architecture",
      label: i18n.t("timeline.emptySuggestions.project.architectureLabel", { ns: "conversation" }),
      prompt: i18n.t("timeline.emptySuggestions.project.architecturePrompt", {
        ns: "conversation",
      }),
    },
    {
      id: "review",
      kind: "review",
      label: i18n.t("timeline.emptySuggestions.project.reviewLabel", { ns: "conversation" }),
      prompt: i18n.t("timeline.emptySuggestions.project.reviewPrompt", { ns: "conversation" }),
    },
    {
      id: "debug",
      kind: "debug",
      label: i18n.t("timeline.emptySuggestions.project.debugLabel", { ns: "conversation" }),
      prompt: i18n.t("timeline.emptySuggestions.project.debugPrompt", { ns: "conversation" }),
    },
    {
      id: "test",
      kind: "test",
      label: i18n.t("timeline.emptySuggestions.project.testLabel", { ns: "conversation" }),
      prompt: i18n.t("timeline.emptySuggestions.project.testPrompt", { ns: "conversation" }),
    },
  ];
}

export function EmptyTimeline({
  onProjectChange,
  onSelectSuggestion,
  projectId,
  projects,
  scopeName,
}: Readonly<{
  onProjectChange: (projectId: string) => void;
  onSelectSuggestion?: ((prompt: string) => void) | undefined;
  projectId: string;
  projects: readonly Project[];
  scopeName?: string;
}>) {
  const temporaryName = scopeName ?? i18n.t("shell.temporaryTask", { ns: "workbench" });
  const isTemporary = projectId === TEMPORARY_TASK_SCOPE_ID;

  return (
    <SharedEmptyTimeline
      labels={{
        conversation: i18n.t("timeline.conversation", { ns: "conversation" }),
        emptyAfter: i18n.t("timeline.emptyAfter", { ns: "conversation" }),
        emptyBefore: i18n.t("timeline.emptyBefore", { ns: "conversation" }),
        selectProject: i18n.t("timeline.selectProject", { ns: "conversation" }),
        suggestions: i18n.t("timeline.emptySuggestionsLabel", { ns: "conversation" }),
      }}
      onProjectChange={onProjectChange}
      onSelectSuggestion={onSelectSuggestion}
      options={[
        { id: TEMPORARY_TASK_SCOPE_ID, name: temporaryName },
        ...projects.map((project) => ({ id: project.id, name: project.name })),
      ]}
      selectedOptionId={projectId}
      suggestions={resolveEmptySuggestions(isTemporary)}
    />
  );
}

export function TimelineState({
  message,
  role,
}: Readonly<{ message: string; role?: "alert" | "status" }>) {
  return (
    <section
      aria-label={i18n.t("timeline.conversation", { ns: "conversation" })}
      className="grid min-h-0 flex-1 place-items-center px-6 text-sm text-muted-foreground"
      role={role}
    >
      {message}
    </section>
  );
}

export function toToolState(status: AgentItemStatus): ToolState {
  // Protocol 状态在视图边界映射到官方 Tool 的完整执行状态，不引入 AI SDK Runtime 类型。
  if (status === "pending") {
    return "input-streaming";
  }
  if (status === "running") {
    return "input-available";
  }
  if (status === "declined") {
    return "output-denied";
  }
  if (status === "failed" || status === "interrupted") {
    return "output-error";
  }
  return "output-available";
}

export function toTaskStatus(status: AgentItemStatus): TaskStatus {
  // Activity 使用 项目 Agent 组件 的四态模型，协议中的拒绝与中断都属于失败终态。
  if (status === "pending") {
    return "pending";
  }
  if (status === "running") {
    return "in_progress";
  }
  if (status === "failed" || status === "declined" || status === "interrupted") {
    return "error";
  }
  return "completed";
}

export function formatStructuredValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value, null, 2);
}

type SubagentTimelineContext = Readonly<{
  onOpenFileDiff: (change: AgentFileChange) => void;
  onOpenSourceFile: (reference: MessageFileReference) => void;
  projectId: string;
  taskId: string;
}>;
const Subagent = /* @__PURE__ */ withAgentLocale(SharedSubagent);

export function SubagentToolItem({
  item,
  itemTiming,
  operation,
  renderItem: ItemContent,
  context,
}: Readonly<{
  item: Extract<AgentItem, { type: "tool" }>;
  itemTiming?: NonNullable<AgentTurn["itemTimings"]>[string] | undefined;
  operation: SubagentOperation;
  renderItem: ComponentType<
    SubagentTimelineContext & {
      item: AgentItem;
      itemTiming?: NonNullable<AgentTurn["itemTimings"]>[string] | undefined;
      isLastTurnItem: boolean;
      turnStatus: AgentTurn["status"];
    }
  >;
  context: SubagentTimelineContext;
}>) {
  const operationStatus = resolveSubagentOperationStatus(item.status, operation.agents);
  const summary = formatSubagentOperationSummary(item.status, operation.agents);

  return (
    <Subagent
      item={item}
      agents={operation.agents}
      prompt={operation.prompt}
      model={operation.model}
      reasoningEffort={operation.reasoningEffort}
      state={
        operationStatus === "in_progress"
          ? "input-available"
          : operationStatus === "error"
            ? "output-error"
            : toToolState(item.status)
      }
      duration={
        itemTiming === undefined ? undefined : (
          <ToolDuration status={item.status} timing={itemTiming} />
        )
      }
      title={`${getSubagentOperationTitle(operation.name)} · ${summary}`}
      loadOlderLabel={i18n.t("timeline.loadOlder", { ns: "conversation" })}
      renderItem={(nested, turn, index) => (
        <ItemContent
          {...context}
          item={nested}
          itemTiming={turn.itemTimings?.[nested.id]}
          isLastTurnItem={index === turn.items.length - 1}
          turnStatus={turn.status}
        />
      )}
    />
  );
}

export function TurnProcessingTime({
  completedAt,
  expanded,
  onToggle,
  startedAt,
  status,
}: TurnProcessingTiming &
  Readonly<{
    expanded?: boolean;
    onToggle?: () => void;
  }>) {
  const { isRunning, totalSeconds } = useTurnProcessingTime({ status, startedAt, completedAt });

  if (totalSeconds === null && !isRunning && onToggle === undefined) return null;
  const duration = totalSeconds === null ? null : formatTurnProcessingDuration(totalSeconds);
  // 标题始终表达执行状态；展开/收起只保留为按钮的可访问名称。
  const content = (
    <>
      <span>
        {i18n.t(status === "completed" ? "timeline.processingCompleted" : "timeline.processing", {
          ns: "conversation",
        })}
        &nbsp;
      </span>
      {duration === null ? (
        <span>{i18n.t("timeline.durationUnknown", { ns: "conversation" })}</span>
      ) : (
        <time dateTime={duration.dateTime}>{duration.label}</time>
      )}
    </>
  );
  const className = "agent-process-header";

  return onToggle === undefined ? (
    <div className={className} data-turn-processing-time="">
      <TraceStatusIcon
        status={isRunning ? "running" : "completed"}
        className="size-3.5 [&_svg]:size-3.5"
      />
      {content}
    </div>
  ) : (
    <button
      aria-expanded={expanded ?? false}
      aria-label={i18n.t(expanded ? "timeline.collapseProcess" : "timeline.expandProcess", {
        ns: "conversation",
      })}
      className={`${className} cursor-pointer text-left transition-colors hover:text-foreground focus-visible:shadow-focus`}
      data-turn-processing-time=""
      onClick={onToggle}
      type="button"
    >
      <TraceStatusIcon
        status={isRunning ? "running" : "completed"}
        className="size-3.5 [&_svg]:size-3.5"
      />
      {content}
      <ChevronRight
        aria-hidden="true"
        className={`size-3.5 text-subtle-foreground transition-transform ${expanded ? "rotate-90" : ""}`}
      />
    </button>
  );
}

export function MessageMetadata({
  editAction,
  lastTurnId,
  lastItemId,
  modeLabel,
  onForkTask,
  text,
}: Readonly<{
  editAction?: ReactNode;
  lastTurnId?: string;
  lastItemId?: string;
  modeLabel?: string;
  onForkTask?: ForkTaskAction;
  text: string;
}>) {
  const [forkPending, setForkPending] = useState(false);
  const forkIdempotencyKeyRef = useRef<string | null>(null);
  const messageActionLockRef = useRef(createAsyncActionLock());

  const copyMessage = () =>
    messageActionLockRef.current.run(async () => {
      try {
        // 只在明确点击时访问 Clipboard，避免渲染阶段触发浏览器权限请求。
        await writeClipboardText(text);
        notifyActionSuccess();
        return true;
      } catch (error) {
        notifyActionError(error);
        return false;
      }
    });

  const forkTask = () =>
    messageActionLockRef.current.run(async () => {
      if (lastTurnId === undefined || onForkTask === undefined) {
        return;
      }
      forkIdempotencyKeyRef.current ??= createUuid();
      setForkPending(true);
      try {
        // 重试复用同一幂等键，避免响应丢失时重复创建任务。
        await onForkTask(lastTurnId, forkIdempotencyKeyRef.current, lastItemId);
        forkIdempotencyKeyRef.current = null;
        notifyActionSuccess();
      } catch (error) {
        notifyActionError(error);
      } finally {
        setForkPending(false);
      }
    });

  return (
    <MessageActions className="mt-2 text-label text-muted-foreground">
      <MessageCopyAction
        copiedLabel={i18n.t("timeline.copied", { ns: "conversation" })}
        copyLabel={i18n.t("timeline.copyMessage", { ns: "conversation" })}
        onCopy={copyMessage}
      />
      {lastTurnId === undefined || onForkTask === undefined ? null : (
        <MessageAction
          disabled={forkPending}
          label={
            forkPending
              ? i18n.t("timeline.forking", { ns: "conversation" })
              : i18n.t("timeline.fork", { ns: "conversation" })
          }
          onClick={() => {
            void forkTask();
          }}
          tooltip={i18n.t("timeline.fork", { ns: "conversation" })}
        >
          <GitFork className="size-3.5" aria-hidden="true" />
        </MessageAction>
      )}
      {editAction}
      {modeLabel === undefined ? null : <span>{modeLabel}</span>}
    </MessageActions>
  );
}
