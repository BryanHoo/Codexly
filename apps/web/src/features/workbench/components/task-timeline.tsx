import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { ReconnectingNotice } from "@codexly/ui/core/reconnecting-notice";
import type { PendingRequest, Project } from "@codexly/protocol";
import { lazy, Suspense, useMemo } from "react";
import { useHistoryLocation } from "@codexly/workbench/history-location";

import { i18n, useTranslation } from "../../../i18n/i18n.js";

import {
  Conversation,
  ConversationContent,
} from "../../../shared/components/agent/conversation.js";
import { Message, type MessageFileReference } from "../../../shared/components/agent/message.js";
import type { RuntimeTaskSnapshot } from "@codexly/client/runtime/task-runtime";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import type { AgentFileChange } from "../../diff/file-change.js";
import type { PendingRequestResolution } from "@codexly/workbench/views/pending-request";
import type { ForkTaskAction } from "./task-timeline-contracts.js";

import { EmptyTimeline, TimelineState } from "./task-timeline-status.js";
import { TurnProcessingTime } from "./task-timeline-status.js";
import { RunningReplyStatus } from "./task-timeline-running.js";
import { TaskStoreTimeline } from "./task-timeline-store.js";
import { PendingPromptDisplay, type PendingPrompt } from "./pending-prompt.js";
import { TimelineFileDownloadProvider } from "./task-timeline-file-changes.js";

export { resolveMessageResponseRendering } from "./task-timeline-running.js";
export { resolveCompletedTurnProcessItemIds } from "./task-timeline-process.js";
const HistoryTaskTimeline = lazy(() =>
  import("../../search/history-task-timeline.js").then((module) => ({
    default: module.HistoryTaskTimeline,
  })),
);
type BuildPlanAction = () => Promise<boolean>;

type TaskTimelineCommonProps = Readonly<{
  pendingRequestsExternal?: boolean;
  onBuildPlan?: BuildPlanAction;
  onForkTask?: ForkTaskAction;
  onOpenFileDiff?: (change: AgentFileChange) => void;
  onReviewFileChanges?: (changes: readonly AgentFileChange[]) => void;
  onOpenSourceFile?: (reference: MessageFileReference) => void;
  onResolvePendingRequest?: (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => Promise<void>;
  runtime?: TaskRuntimeView;
  projectRootPath?: string;
  scrollToBottomSignal?: number;
  submissionStartedAt?: string;
  pendingPrompt?: PendingPrompt | undefined;
  submissionTurnId?: string;
  startingSnapshot?: RuntimeTaskSnapshot;
}>;

type TaskTimelineProps = TaskTimelineCommonProps &
  Readonly<
    | {
        onProjectChange: (projectId: string) => void;
        onSelectSuggestion?: (prompt: string) => void;
        projectId: string;
        projects: readonly Project[];
        taskId?: undefined;
      }
    | {
        onProjectChange: (projectId: string) => void;
        onSelectSuggestion?: (prompt: string) => void;
        projectId: string;
        projects: readonly Project[];
        scopeName: string;
        taskId?: undefined;
        temporary: true;
      }
    | {
        taskId: string;
        projectId: string;
      }
  >;

const ignoreFileChange = () => undefined;
const ignoreSourceFile = () => undefined;
const ignoreFileChanges = () => undefined;
const ignorePendingRequest = () => Promise.resolve();
export function TaskTimeline(props: TaskTimelineProps) {
  useTranslation("conversation");
  const location = useHistoryLocation((state) =>
    state.location?.projectId === props.projectId && state.location.taskId === props.taskId
      ? state.location
      : null,
  );
  if (location !== null) {
    return (
      <Suspense
        fallback={
          <LoadingSkeleton
            variant="conversation"
            className="min-h-0 flex-1 overflow-hidden px-6 py-5"
            label={i18n.t("timeline.loading", { ns: "conversation" })}
          />
        }
      >
        <HistoryTaskTimeline
          location={location}
          {...(props.onForkTask === undefined ? {} : { onForkTask: props.onForkTask })}
          {...(props.onOpenFileDiff === undefined ? {} : { onOpenFileDiff: props.onOpenFileDiff })}
          {...(props.onOpenSourceFile === undefined
            ? {}
            : { onOpenSourceFile: props.onOpenSourceFile })}
          {...(props.onReviewFileChanges === undefined
            ? {}
            : { onReviewFileChanges: props.onReviewFileChanges })}
        />
      </Suspense>
    );
  }
  if (props.taskId === undefined) {
    if (props.submissionStartedAt !== undefined) {
      return (
        <Conversation
          aria-label={i18n.t("timeline.conversation", { ns: "conversation" })}
          conversationId={`${props.projectId}:new-chat`}
        >
          <ConversationContent className="gap-6">
            {props.pendingPrompt === undefined ? (
              <Message from="assistant">
                <TurnProcessingTime
                  status="running"
                  completedAt={null}
                  startedAt={props.submissionStartedAt}
                />
                <RunningReplyStatus />
              </Message>
            ) : (
              <PendingPromptDisplay
                prompt={props.pendingPrompt}
                startedAt={props.submissionStartedAt}
              />
            )}
          </ConversationContent>
        </Conversation>
      );
    }
    return (
      <EmptyTimeline
        onProjectChange={props.onProjectChange}
        onSelectSuggestion={props.onSelectSuggestion}
        projectId={props.projectId}
        projects={props.projects}
        {...("temporary" in props ? { scopeName: props.scopeName } : {})}
      />
    );
  }
  const {
    pendingRequestsExternal = false,
    onBuildPlan,
    onForkTask,
    onOpenFileDiff,
    onOpenSourceFile,
    onReviewFileChanges,
    projectRootPath,
    onResolvePendingRequest,
    runtime,
    scrollToBottomSignal,
    submissionStartedAt,
    pendingPrompt,
    submissionTurnId,
    startingSnapshot,
  } = props;
  if (runtime === undefined) {
    return (
      <LoadingSkeleton
        variant="conversation"
        className="min-h-0 flex-1 overflow-hidden px-6 py-5"
        label={i18n.t("timeline.loading", { ns: "conversation" })}
      />
    );
  }
  return (
    <TimelineFileDownloadProvider
      projectId={props.projectId}
      {...(projectRootPath === undefined ? {} : { rootPath: projectRootPath })}
    >
      <ActiveTaskTimeline
        pendingRequestsExternal={pendingRequestsExternal}
        onOpenFileDiff={onOpenFileDiff ?? ignoreFileChange}
        onOpenSourceFile={onOpenSourceFile ?? ignoreSourceFile}
        onReviewFileChanges={onReviewFileChanges ?? ignoreFileChanges}
        onResolvePendingRequest={onResolvePendingRequest ?? ignorePendingRequest}
        {...(onBuildPlan === undefined ? {} : { onBuildPlan })}
        {...(onForkTask === undefined ? {} : { onForkTask })}
        runtime={runtime}
        scrollToBottomSignal={scrollToBottomSignal}
        submissionStartedAt={submissionStartedAt}
        pendingPrompt={pendingPrompt}
        submissionTurnId={submissionTurnId}
        startingSnapshot={startingSnapshot}
      />
    </TimelineFileDownloadProvider>
  );
}

function ActiveTaskTimeline({
  pendingRequestsExternal,
  onBuildPlan,
  onForkTask,
  onOpenFileDiff,
  onOpenSourceFile,
  onReviewFileChanges,
  onResolvePendingRequest,
  runtime,
  scrollToBottomSignal,
  submissionStartedAt,
  pendingPrompt,
  submissionTurnId,
  startingSnapshot,
}: Readonly<{
  pendingRequestsExternal: boolean;
  onResolvePendingRequest: (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => Promise<void>;
  onOpenFileDiff: (change: AgentFileChange) => void;
  onForkTask?: ForkTaskAction;
  onOpenSourceFile: (reference: MessageFileReference) => void;
  onReviewFileChanges: (changes: readonly AgentFileChange[]) => void;
  onBuildPlan?: BuildPlanAction;
  runtime: TaskRuntimeView;
  scrollToBottomSignal: number | undefined;
  submissionStartedAt: string | undefined;
  pendingPrompt: PendingPrompt | undefined;
  submissionTurnId: string | undefined;
  startingSnapshot: RuntimeTaskSnapshot | undefined;
}>) {
  if (runtime.error !== null) {
    return (
      <TimelineState message={i18n.t("timeline.loadError", { ns: "conversation" })} role="alert" />
    );
  }
  if (runtime.isPending || runtime.metadata === undefined) {
    if (startingSnapshot !== undefined) {
      return <TaskSnapshotTimeline connected={false} snapshot={startingSnapshot} />;
    }
    return (
      <LoadingSkeleton
        variant="conversation"
        className="min-h-0 flex-1 overflow-hidden px-6 py-5"
        label={i18n.t("timeline.loading", { ns: "conversation" })}
      />
    );
  }
  if (runtime.store === undefined) {
    return (
      <LoadingSkeleton
        variant="conversation"
        className="min-h-0 flex-1 overflow-hidden px-6 py-5"
        label={i18n.t("timeline.loading", { ns: "conversation" })}
      />
    );
  }
  return (
    <>
      <ReconnectingNotice
        asToast
        key={runtime.metadata.id}
        message={i18n.t("timeline.reconnecting", { ns: "conversation" })}
        reconnecting={runtime.connectionState === "reconnecting"}
      />
      <TaskStoreTimeline
        pendingRequestsExternal={pendingRequestsExternal}
        connected={runtime.connectionState === "connected"}
        hasOlderHistory={runtime.hasOlderHistory}
        isLoadingOlderHistory={runtime.isLoadingOlderHistory}
        olderHistoryError={runtime.olderHistoryError}
        {...(onBuildPlan === undefined ? {} : { onBuildPlan })}
        {...(onForkTask === undefined ? {} : { onForkTask })}
        onOpenFileDiff={onOpenFileDiff}
        onOpenSourceFile={onOpenSourceFile}
        onReviewFileChanges={onReviewFileChanges}
        onResolvePendingRequest={onResolvePendingRequest}
        onLoadOlderHistory={runtime.loadOlderHistory}
        {...(scrollToBottomSignal === undefined ? {} : { scrollToBottomSignal })}
        store={runtime.store}
        {...(submissionStartedAt === undefined ? {} : { submissionStartedAt })}
        {...(pendingPrompt === undefined ? {} : { pendingPrompt })}
        {...(submissionTurnId === undefined ? {} : { submissionTurnId })}
      />
    </>
  );
}

export function TaskSnapshotTimeline({
  connected = true,
  onBuildPlan,
  onForkTask,
  onOpenFileDiff = () => undefined,
  onOpenSourceFile = () => undefined,
  onReviewFileChanges = () => undefined,
  onResolvePendingRequest = () => Promise.resolve(),
  snapshot,
}: Readonly<{
  connected?: boolean;
  onBuildPlan?: BuildPlanAction;
  onForkTask?: ForkTaskAction;
  onOpenFileDiff?: (change: AgentFileChange) => void;
  onOpenSourceFile?: (reference: MessageFileReference) => void;
  onReviewFileChanges?: (changes: readonly AgentFileChange[]) => void;
  onResolvePendingRequest?: (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => Promise<void>;
  snapshot: RuntimeTaskSnapshot;
}>) {
  useTranslation("conversation");
  const store = useMemo(
    // 启动快照也进入统一归一化边界，确保分组、容量限制和渲染行为与实时 Store 一致。
    () =>
      createTaskStore(
        { projectId: snapshot.projectId, taskId: snapshot.id },
        {
          checkpoint: { sequence: 0, sessionId: "starting-snapshot" },
          snapshot,
        },
      ),
    [snapshot],
  );
  return (
    <TaskStoreTimeline
      connected={connected}
      {...(onBuildPlan === undefined ? {} : { onBuildPlan })}
      {...(onForkTask === undefined ? {} : { onForkTask })}
      onOpenFileDiff={onOpenFileDiff}
      onOpenSourceFile={onOpenSourceFile}
      onReviewFileChanges={onReviewFileChanges}
      onResolvePendingRequest={onResolvePendingRequest}
      store={store}
    />
  );
}
