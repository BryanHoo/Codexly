import { SubagentDialog as SharedSubagentDialog } from "@codexly/ui/agent/subagent-dialog";
import { isAcpSubagentItemId } from "@codexly/frontend-core/acp-subagent-presentation";
import { TaskTimelinePagination } from "@codexly/ui/agent/task-timeline-pagination";
import {
  SubagentContent as SharedSubagentContent,
  SubagentThreadContent as SharedSubagentThreadContent,
} from "@codexly/ui/agent/subagent";
import { useStore } from "zustand";
import { TimelineItemContent } from "./task-timeline-items.js";
import { StoredTimelineItemContent } from "./task-timeline-store-items.js";
import type { TaskStore, TaskItemStore } from "@codexly/client/runtime/task-store";
import type { ProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import {
  useTaskRuntime,
  type TaskRuntimeView,
} from "@codexly/client/runtime/use-task-runtime";
import { withAgentLocale } from "@codexly/workbench/views/with-agent-locale";
import { parseSubagentOperation, type SubagentSelection } from "./subagent.js";
import { i18n, useTranslation } from "../../../i18n/i18n.js";
import { TurnProcessHistory } from "./task-timeline-lazy-process.js";
import { TimelineResourceProvider } from "@codexly/workbench/views/timeline-resource-provider";

const SubagentDialog = /* @__PURE__ */ withAgentLocale(SharedSubagentDialog);
const SubagentContent = /* @__PURE__ */ withAgentLocale(SharedSubagentContent);
const SubagentThreadContent = /* @__PURE__ */ withAgentLocale(SharedSubagentThreadContent);
const ignoreFile = () => undefined;
type SubagentOutputDialogProps = Readonly<{
  onClose: () => void;
  onLocateRequest?: ((requestId: string) => void) | undefined;
  projectId: string;
  projectRuntime: ProjectRuntimeManager;
  selection: SubagentSelection | null;
}>;

function SubagentOutputState({ message, role }: { message: string; role?: "alert" | "status" }) {
  return (
    <div
      className="grid min-h-24 place-items-center text-body-small text-muted-foreground"
      role={role}
    >
      {message}
    </div>
  );
}

export function SubagentOutputDialog(props: SubagentOutputDialogProps) {
  if (props.selection === null) return null;
  // 切换入口目标时重置分页和跟随身份，旧订阅随弹窗卸载，不沿用另一任务的阅读位置。
  return (
    <OpenSubagentOutputDialog
      {...props}
      selection={props.selection}
      key={`${props.projectId}:${props.selection.taskId}:${props.selection.embedded?.itemId ?? ""}`}
    />
  );
}

function OpenSubagentOutputDialog({
  onClose,
  onLocateRequest,
  projectId,
  projectRuntime,
  selection,
}: Omit<SubagentOutputDialogProps, "selection"> & { selection: SubagentSelection }) {
  const { t } = useTranslation("workbench");
  const runtime = useTaskRuntime(
    projectId,
    selection.embedded?.parentTaskId ?? selection.taskId,
    projectRuntime,
  );
  let content;
  if (runtime.error !== null) content = <UnavailableOutput selection={selection} />;
  else if (runtime.isPending || !runtime.metadata || !runtime.store)
    content = <SubagentOutputState message={t("subagentOutput.loading")} role="status" />;
  else
    content =
      selection.embedded && !isAcpSubagentItemId(selection.embedded.itemId) ? (
        <EmbeddedTimeline
          store={runtime.store}
          selection={selection}
          itemId={selection.embedded.itemId}
          projectId={projectId}
          taskId={selection.embedded.parentTaskId}
        />
      ) : (
        <IndependentTimeline store={runtime.store} runtime={runtime} selection={selection} />
      );
  return (
    <SubagentDialog
      selection={selection}
      title={t("subagentOutput.title")}
      closeLabel={t("subagentOutput.close")}
      onClose={onClose}
      onLocateRequest={onLocateRequest}
    >
      <TimelineResourceProvider
        taskId={selection.embedded?.parentTaskId ?? selection.taskId}
        projectId={projectId}
        rootPath={runtime.metadata?.workspacePath}
      >
        {content}
      </TimelineResourceProvider>
    </SubagentDialog>
  );
}

function UnavailableOutput({ selection }: { selection: SubagentSelection }) {
  const { t } = useTranslation("workbench");
  return (
    <>
      <SubagentContent
        agents={[selection]}
        prompt={selection.prompt}
        model={selection.model}
        reasoningEffort={selection.reasoningEffort}
        loadOlderLabel={i18n.t("timeline.loadOlder", { ns: "conversation" })}
      />
      <SubagentOutputState message={t("subagentOutput.error")} role="alert" />
    </>
  );
}

function EmbeddedTimeline({
  selection,
  store,
  itemId,
  projectId,
  taskId,
}: {
  store: TaskStore;
  itemId: string;
  selection: SubagentSelection;
  projectId: string;
  taskId: string;
}) {
  const itemStore = useStore(store, (state) => {
    if (selection.itemKey) return state.itemStoresByKey.get(selection.itemKey);
    for (const candidate of state.itemStoresByKey.values())
      if (candidate.peek().id === itemId) return candidate;
    return undefined;
  });
  return itemStore ? (
    <EmbeddedContent
      selection={selection}
      itemStore={itemStore}
      projectId={projectId}
      taskId={taskId}
    />
  ) : (
    <UnavailableOutput selection={selection} />
  );
}

function EmbeddedContent({
  selection,
  itemStore,
  projectId,
  taskId,
}: {
  itemStore: TaskItemStore;
  selection: SubagentSelection;
  projectId: string;
  taskId: string;
}) {
  // 内嵌执行记录与委派工具结果都从父任务的目标条目增量更新。
  useStore(itemStore, (state) => state.revision);
  const item = itemStore.read();
  if (item.type !== "tool") return <UnavailableOutput selection={selection} />;
  const operation = parseSubagentOperation(item, taskId);
  if (!operation) return <UnavailableOutput selection={selection} />;
  return (
    <SubagentContent
      item={item}
      agents={operation.agents
        .filter((agent) => agent.taskId === selection.taskId)
        .map((agent) => ({ ...agent, status: selection.status }))}
      prompt={operation.prompt}
      model={operation.model}
      reasoningEffort={operation.reasoningEffort}
      loadOlderLabel={i18n.t("timeline.loadOlder", { ns: "conversation" })}
      // 共享协议到桌面协议只映射可展示的条目；思考严格使用公开摘要。
      renderItem={(nested, turn, index) =>
        nested.type !== "message" &&
        nested.type !== "reasoning" &&
        nested.type !== "tool" &&
        nested.type !== "activity" &&
        nested.type !== "command" ? null : (
          <TimelineItemContent
            item={
              nested.type === "reasoning"
                ? { id: nested.id, type: "reasoning", content:"", summary: nested.summary }
                : nested
            }
            itemTiming={turn.itemTimings?.[nested.id]}
            isLastTurnItem={index === turn.items.length - 1}
            turnStatus={turn.status}
            projectId={projectId}
            taskId={taskId}
            onOpenFileDiff={ignoreFile}
            onOpenSourceFile={ignoreFile}
          />
        )
      }
    />
  );
}

function IndependentTimeline({
  store,
  runtime,
  selection,
}: {
  store: TaskStore;
  runtime: TaskRuntimeView;
  selection: SubagentSelection;
}) {
  const { projectId, taskId } = store.getState();
  const acpItemPrefix = selection.embedded?.itemId;
  const firstKey = useStore(store, (state) =>
    acpItemPrefix ? undefined : state.itemKeysByTurnId[state.turnIds[0] ?? ""]?.[0],
  );
  const firstItem = firstKey ? store.getState().itemStoresByKey.get(firstKey)?.peek() : undefined;
  const initialPrompt =
    firstKey &&
    firstItem?.type === "message" &&
    firstItem.role === "user" &&
    (firstItem.attachments?.length ?? 0) === 0 &&
    (firstItem.skills?.length ?? 0) === 0
      ? { entryId: firstKey, text: firstItem.text }
      : undefined;
  return (
    <SubagentThreadContent
      store={store}
      initialPrompt={initialPrompt}
      acpItemPrefix={acpItemPrefix}
      taskId={selection.taskId}
      selection={selection}
      status={selection.status}
      olderHistory={
        runtime.hasOlderHistory ? (
          <TaskTimelinePagination
            error={runtime.olderHistoryError}
            isLoading={runtime.isLoadingOlderHistory}
            onLoad={runtime.loadOlderHistory}
            t={(key) => i18n.t(key, { ns: "conversation" })}
          />
        ) : null
      }
      renderProcess={(turn) =>
        turn.processCursor ? (
          <TurnProcessHistory
            expanded
            initialCursor={turn.processCursor}
            projectId={projectId}
            taskId={taskId}
            turnId={turn.id}
            onOpenFileDiff={ignoreFile}
            onOpenSourceFile={ignoreFile}
          />
        ) : null
      }
      renderItem={(entry, turn) => {
        const itemId = store.getState().itemStoresByKey.get(entry.id)?.peek().id;
        const itemTiming = itemId ? turn.itemTimings?.[itemId] : undefined;
        return (
          <StoredTimelineItemContent
            store={store}
            itemKey={entry.id}
            isLastTurnItem={entry.last}
            turnStatus={turn.status}
            {...(itemTiming ? { itemTiming } : {})}
            projectId={projectId}
            taskId={taskId}
            onOpenFileDiff={ignoreFile}
            onOpenSourceFile={ignoreFile}
          />
        );
      }}
    />
  );
}
