import { ToolInvocationContent } from "@codexly/ui/agent/tool-invocation-content";
import { BuildPlanButton } from "@codexly/ui/agent/task-timeline-build-plan-button";
import { AcpCompactionRow } from "@codexly/ui/agent/acp-session-updates";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { getToolTitle } from "@codexly/frontend-core/tool-presentation";
import { resolveTimelineActivityStatus } from "@codexly/frontend-core/turn-process";
import { buildCommandOutputUrl } from "@codexly/client";
import { buildNativeTaskAttachmentUrl,nativeResourceBase } from "@/platform/native-asset-url.js";
import { notifyActionError } from "../../notifications/action-notifications.js";
import { nativeClient } from "../../projects/project-query-contracts.js";
import type { AgentItem, AgentTurn } from "@/protocol/index.js";
import { FileText } from "lucide-react";

import { i18n } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import { Attachments } from "../../../shared/components/agent/attachments.js";
import { cn } from "../../../shared/lib/utils.js";
import type { TextSnapshot } from "../../../shared/lib/append-only-text.js";

import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import {
  MessageContent,
  type MessageFileReference,
} from "../../../shared/components/agent/message.js";
import {
  Plan,
  PlanAction,
  PlanContent,
  PlanDescription,
  PlanFooter,
  PlanHeader,
  PlanTitle,
  PlanTrigger,
} from "../../../shared/components/agent/plan.js";
import { Task, TaskContent, TaskItem, TaskTrigger } from "../../../shared/components/agent/task.js";
import {
  Terminal,
  TerminalActions,
  TerminalContent,
  TerminalCopyButton,
  TerminalHeader,
  TerminalTitle,
} from "../../../shared/components/agent/terminal.js";
import {
  Tool,
  ToolBody,
  ToolContent,
  ToolHeader,
  ToolInput,
} from "../../../shared/components/agent/tool.js";
import { RETAINED_COMMAND_OUTPUT_MARKER } from "@codexly/client/runtime/task-store";
import type { CommandOutputView } from "@codexly/client/runtime/command-output-buffer";
import type { AgentFileChange } from "../../diff/file-change.js";
import { MessageFileAttachment } from "./message-file-attachment.js";
import { MessageImageAttachment } from "./message-image-attachment.js";
import { SkillToken } from "./skill-token.js";
import { AsyncQuestionHistory } from "@codexly/ui/core/async-question-history";
import { parseSubagentOperation } from "./subagent.js";
import { reasoningTitle } from "./reasoning-title.js";
import {
  getReasoningBodyProps,
  hasReasoningSummary,
} from "@codexly/frontend-core/reasoning-summary";

import type { BuildPlanAction } from "./task-timeline-contracts.js";
import { TimelineFileChangePresentation, LegacyTimelineFileChange } from "./task-timeline-file-changes.js";
import {
  ApprovalReviewItem,
  getCommandLabel,
  getReviewMessageText,
  resolveMessageResponseRendering,
} from "./task-timeline-running.js";
import {
  SubagentToolItem,
  ToolDuration,
  toTaskStatus,
  toToolState,
} from "./task-timeline-status.js";

// 覆盖 Streamdown 的 whitespace-normal，保留用户原文中的单换行和缩进。
const preservedUserMessageClassName = "whitespace-pre-wrap!";

export function TimelineItemContent({
  commandOutput,
  isLastTurnItem,
  item,
  itemTiming,
  onBuildPlan,
  onOpenFileDiff,
  onOpenSourceFile,
  projectId,
  taskId,
  turnStatus,
  textSource,
}: Readonly<{
  commandOutput?: CommandOutputView;
  isLastTurnItem: boolean;
  item: AgentItem;
  itemTiming?: NonNullable<AgentTurn["itemTimings"]>[string] | undefined;
  onBuildPlan?: BuildPlanAction;
  onOpenFileDiff: (change: AgentFileChange) => void;
  onOpenSourceFile: (reference: MessageFileReference) => void;
  projectId: string;
  taskId: string;
  turnStatus: AgentTurn["status"];
  textSource?: TextSnapshot;
}>) {
  const toolDuration =
    (item.type === "command" || item.type === "tool") && itemTiming !== undefined ? (
      <ToolDuration status={item.status} timing={itemTiming} />
    ) : undefined;
  switch (item.type) {
    case "message": {
      if (item.role === "assistant" && item.questions !== undefined) {
        return <AsyncQuestionHistory item={item} />;
      }
      const attachments = item.attachments ?? [];
      const skills = item.role === "user" ? (item.skills ?? []) : [];
      const mentionedSkillNames = new Set(
        [...item.text.matchAll(/\$([A-Za-z0-9_-]+)/gu)].map((match) => match[1]),
      );
      const missingSkills = skills.filter((skill) => !mentionedSkillNames.has(skill.name));
      const responseRendering = resolveMessageResponseRendering({
        isLastTurnItem,
        role: item.role,
        turnStatus,
      });
      const hasTextContent = missingSkills.length > 0 || item.text.length > 0;
      const messageBody = hasTextContent ? (
        <div>
          {missingSkills.length === 0 ? null : (
            <span
              className="inline"
              aria-label={i18n.t("timeline.skillsUsed", { ns: "conversation" })}
            >
              {missingSkills.map((skill) => (
                <SkillToken
                  className="me-1.5"
                  data-message-skill={skill.name}
                  data-skill-token=""
                  key={skill.name}
                  name={skill.name}
                />
              ))}
            </span>
          )}
          {item.text.length === 0 ? null : (
            <LazyMessageResponse
              className={cn(
                missingSkills.length > 0 && "inline [&>p:first-child]:inline",
                item.role === "user" && preservedUserMessageClassName,
              )}
              {...responseRendering}
              {...(textSource === undefined ? {} : { textSource })}
              onOpenFileReference={onOpenSourceFile}
              promptFileReferences={item.role === "user"}
              previewFileReferences={item.role === "assistant" && turnStatus !== "running"}
            >
              {item.text}
            </LazyMessageResponse>
          )}
        </div>
      ) : null;
      const attachmentBody =
        attachments.length === 0 ? null : (
          <Attachments
            className={`${item.role === "user" ? "justify-end" : "justify-start"} gap-2 px-0 pb-0`}
            aria-label={i18n.t("timeline.attachments", { ns: "conversation" })}
          >
            {attachments.map((attachment) => {
              const attachmentUrl = buildNativeTaskAttachmentUrl(projectId, taskId, attachment.id);
              if (attachment.kind === "image") {
                return (
                  <MessageImageAttachment
                    key={attachment.id}
                    name={attachment.name}
                    {...(attachment.id.startsWith("history-") && {
                      thumbnail: attachment.size > 64 * 1024,
                      openOriginal: () => {
                        void nativeClient.openTaskAttachment(projectId, taskId, attachment.id).catch(notifyActionError);
                      },
                    })}
                    url={attachmentUrl}
                  />
                );
              }
              return (
                <MessageFileAttachment attachment={attachment} key={attachment.id} projectId={projectId} taskId={taskId} url={attachmentUrl} />
              );
            })}
          </Attachments>
        );

      if (item.role === "assistant") {
        return (
          <MessageContent className="w-full">
            <div className="flex min-w-0 w-full flex-col gap-2">
              {attachmentBody}
              {messageBody}
            </div>
          </MessageContent>
        );
      }

      return (
        // 确定横向可用空间，避免用户气泡在嵌套收缩容器中提前换行或截断。
        <div className="flex w-full flex-col items-end gap-2">
          {attachmentBody}
          {messageBody === null ? null : (
            <MessageContent data-message-text="true">{messageBody}</MessageContent>
          )}
        </div>
      );
    }
    case "review":
      return (
        <MessageContent>
          <p>{getReviewMessageText(item)}</p>
        </MessageContent>
      );
    case "approval_review":
      return <ApprovalReviewItem item={item} />;
    case "reasoning": {
      if (!hasReasoningSummary(item.summary)) return null;
      const fallback = i18n.t("timeline.reasoning", { ns: "conversation" });
      return (
        <Tool data-reasoning-summary="" isStreaming={turnStatus === "running" && isLastTurnItem}>
          <ToolHeader
            state={turnStatus === "running" && isLastTurnItem ? "input-available" : "output-available"}
            title={reasoningTitle(item.summary, fallback)}
          />
          <ToolContent>
            <LazyMessageResponse
              {...getReasoningBodyProps(item.summary, textSource)}
              mode={turnStatus === "running" && isLastTurnItem ? "streaming" : "static"}
              onOpenFileReference={onOpenSourceFile}
            />
          </ToolContent>
        </Tool>
      );
    }
    case "command": {
      const commandLabel = getCommandLabel(item.command);
      const renderedCommandOutput =
        item.output === RETAINED_COMMAND_OUTPUT_MARKER
          ? i18n.t("timeline.outputRetained", { ns: "conversation" })
          : commandOutput?.hasOutput
            ? commandOutput
            : (item.output ?? item.cwd);
      const outputOmitted = commandOutput?.outputOmitted ?? item.outputOmitted;
      const hasOmittedOutput = outputOmitted.bytes > 0 || outputOmitted.lines > 0;
      const isStreamingCommand = turnStatus === "running" && item.status === "running";
      return (
        <Tool>
          <ToolHeader
            duration={toolDuration}
            state={toToolState(item.status)}
            title={commandLabel}
          />
          <ToolBody>
            <div className="mb-2 space-y-4">
              {/* 命令文本与工作目录共同构成调用输入，展开后必须完整展示。 */}
              <ToolInput input={{ command: item.command, cwd: item.cwd }} />
              <Terminal isStreaming={isStreamingCommand} output={renderedCommandOutput}>
                <TerminalHeader>
                  <TerminalTitle>{i18n.t("timeline.output", { ns: "conversation" })}</TerminalTitle>
                  <TerminalActions>
                    <TerminalCopyButton />
                  </TerminalActions>
                </TerminalHeader>
                <TerminalContent>
                  {hasOmittedOutput ? (
                    <p className="mt-2 text-warning">
                      {i18n.t("timeline.outputOmitted", {
                        bytes: outputOmitted.bytes,
                        lines: outputOmitted.lines,
                        ns: "conversation",
                      })}
                    </p>
                  ) : null}
                </TerminalContent>
              </Terminal>
            </div>
          </ToolBody>
        </Tool>
      );
    }
    case "file_change": {
      return <TimelineFileChangePresentation item={item} onOpen={onOpenFileDiff} turnStatus={turnStatus}>
        <LegacyTimelineFileChange item={item} onOpenFileDiff={onOpenFileDiff} turnStatus={turnStatus} />
      </TimelineFileChangePresentation>;
    }
    case "tool": {
      const subagentOperation = parseSubagentOperation(item);
      if (subagentOperation !== null) {
        return (
          <SubagentToolItem
            item={item}
            itemTiming={itemTiming}
            operation={subagentOperation}
            renderItem={TimelineItemContent}
            context={{ onOpenFileDiff, onOpenSourceFile, projectId, taskId }}
          />
        );
      }
      const outputId = item.liveOutputId;
      const hasErrorOutput =
        item.status === "failed" || item.status === "declined" || item.status === "interrupted";
      return (
        <Tool>
          <ToolHeader
            duration={toolDuration}
            state={toToolState(item.status)}
            title={item.progress === undefined ? getToolTitle(item) : `${getToolTitle(item)} · ${item.progress}`}
          />
          <ToolContent>
            {item.progress === undefined ? null : (
              <p className="text-label leading-5 text-muted-foreground" role="status">
                {item.progress}
              </p>
            )}
            <ToolInvocationContent
              item={item}
              failed={hasErrorOutput}
              labels={{
                loading: i18n.t("projectDialog.loadingSource", { ns: "workbench" }),
                error: i18n.t("projectDialog.loadSourceError", { ns: "workbench" }),
              }}
              {...(outputId && {
                liveOutputUrl: nativeResourceBase() + buildCommandOutputUrl(projectId, taskId, outputId),
              })}
              attachmentUrl={(attachment) => buildNativeTaskAttachmentUrl(projectId, taskId, attachment.id)}
              attachmentScope={{ projectId, taskId }}
              Attachment={MessageFileAttachment}
            />
          </ToolContent>
        </Tool>
      );
    }
    case "plan": {
      // Plan Item 没有独立状态；运行中 Turn 的最后一个 Item 即当前流式计划。
      const isStreamingPlan = turnStatus === "running" && isLastTurnItem;
      return (
        <Plan defaultOpen isStreaming={isStreamingPlan}>
          <PlanHeader>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <FileText aria-hidden="true" className="size-4 shrink-0" />
                <PlanTitle>{i18n.t("timeline.plan", { ns: "conversation" })}</PlanTitle>
              </div>
              <PlanDescription>
                {isStreamingPlan
                  ? i18n.t("timeline.planGenerating", { ns: "conversation" })
                  : i18n.t("timeline.planReady", { ns: "conversation" })}
              </PlanDescription>
            </div>
            <PlanTrigger />
          </PlanHeader>
          <PlanContent>
            <LazyMessageResponse
              {...(textSource === undefined ? {} : { textSource })}
              mode={isStreamingPlan ? "streaming" : "static"}
            >
              {item.text}
            </LazyMessageResponse>
          </PlanContent>
          {isStreamingPlan || onBuildPlan === undefined ? null : (
            <PlanFooter className="justify-end">
              <PlanAction>
                <BuildPlanButton
                  label={i18n.t("timeline.buildPlan", { ns: "conversation" })}
                  onBuildPlan={onBuildPlan}
                />
              </PlanAction>
            </PlanFooter>
          )}
        </Plan>
      );
    }
    case "compaction":
      return (
        <AcpCompactionRow
          status={item.status}
          turnRunning={turnStatus === "running"}
          label={(status) => i18n.t(`timeline.compaction.${status}`, { ns: "conversation" })}
          summary={item.summary ?? ""}
          error={item.error ?? undefined}
          Summary={LazyMessageResponse}
        />
      );
    case "activity": {
      // Codex 的 imageView 在两端均映射为固定标签，detail 保留原始图片路径。
      const imagePath = item.label === "查看图片" ? item.detail : undefined;
      const status = resolveTimelineActivityStatus(item, turnStatus);
      if (status === undefined) return null;
      return (
        <Task
          collapsible={item.detail !== undefined}
          status={toTaskStatus(status)}
        >
          <TaskTrigger title={item.label} />
          {item.detail === undefined ? null : (
            <TaskContent>
              <TaskItem>
                {imagePath === undefined || imagePath.trim().length === 0 ? item.detail : (
                  <Button
                    className="max-w-full whitespace-normal text-left text-meta [overflow-wrap:anywhere]"
                    contentAlign="start"
                    onClick={() => {
                      onOpenSourceFile({ path: imagePath, lineNumber: null });
                    }}
                    size="embedded"
                    type="button"
                    variant="link"
                  >
                    {formatDisplayPath(imagePath)}
                  </Button>
                )}
              </TaskItem>
            </TaskContent>
          )}
        </Task>
      );
    }
    case "runtime_status": {
      const status = toTaskStatus(item.status);
      if (item.kind === "safety_buffering") {
        return (
          <Task collapsible={item.fasterModel !== undefined} status={status}>
            <TaskTrigger
              title={i18n.t("timeline.runtimeStatus.safetyBuffering", {
                model: item.model,
                ns: "conversation",
              })}
            />
            {item.fasterModel === undefined ? null : (
              <TaskContent>
                <TaskItem>
                  {i18n.t("timeline.runtimeStatus.fasterModel", {
                    model: item.fasterModel,
                    ns: "conversation",
                  })}
                </TaskItem>
              </TaskContent>
            )}
          </Task>
        );
      }
      if (item.kind === "model_rerouted") {
        return (
          <Task collapsible={false} status={status}>
            <TaskTrigger
              title={i18n.t("timeline.runtimeStatus.modelRerouted", {
                fromModel: item.fromModel,
                ns: "conversation",
                toModel: item.toModel,
              })}
            />
          </Task>
        );
      }
      return (
        <Task
          collapsible={item.detail !== undefined || item.durationMs !== undefined}
          status={status}
        >
          <TaskTrigger
            title={i18n.t("timeline.runtimeStatus.hook", {
              eventName: item.eventName,
              ns: "conversation",
            })}
          />
          {item.detail === undefined && item.durationMs === undefined ? null : (
            <TaskContent>
              {item.detail === undefined ? null : <TaskItem>{item.detail}</TaskItem>}
              {item.durationMs === undefined ? null : (
                <TaskItem>
                  {i18n.t("timeline.runtimeStatus.duration", {
                    duration: item.durationMs,
                    ns: "conversation",
                  })}
                </TaskItem>
              )}
            </TaskContent>
          )}
        </Task>
      );
    }
  }
}
