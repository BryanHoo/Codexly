import { useTaskPromptPending } from "@codexly/ui/core/task-prompt-submission";
import "../../../i18n/task-session-id.js";
import { copyTaskSessionId } from "@codexly/ui/core/copy-task-session-id";
import { taskPromptScope, useTaskPromptSubmission } from "@codexly/ui/core/task-prompt-submission";
import { ConversationExportMenuItem } from "@codexly/ui/core/conversation-export-menu-item";
import { SidebarActiveTaskRow } from "@codexly/ui/core/sidebar-active-task-row";
import type { SidebarActiveTask } from "@codexly/frontend-core/sidebar-task-shortcuts";
import { SidebarTaskAnchor } from "@codexly/ui/core/sidebar-task-anchor";
import { getSplitAction, useSplitWorkspace } from "@codexly/ui/core/split-workspace";
import { splitPaneKey } from "@codexly/frontend-core/split-workspace";
import { PanelsTopLeft } from "lucide-react";
import { SidebarTaskLabel } from "@codexly/ui/core/sidebar-task-label";
import { resolveSidebarTaskStatus, SidebarStatusBadge } from "@codexly/ui/core/sidebar-task-status";
import { taskEngine } from "@codexly/protocol";
import { TEMPORARY_TASK_SCOPE_ID, type AgentTask } from "@/protocol/index.js";
import { Archive, Copy, Ellipsis, Pencil, Pin, Trash2 } from "lucide-react";
import { createLink } from "@tanstack/react-router";
const TaskRouteLink = createLink(SidebarTaskAnchor);

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../shared/components/core/dropdown-menu.js";
import { nativeClient } from "../../projects/project-query-contracts.js";
import { copyText } from "../../../platform/tauri/clipboard.js";
import { formatTaskAge } from "@codexly/workbench/project-data";
import type { TaskAttention } from "@codexly/client/runtime/task-activity";
import { useTaskInteractionBlocked } from "@codexly/workbench/views/task-interaction";

type TaskLinkProps = Readonly<{
  active: boolean;
  attention: TaskAttention;
  isActionPending: boolean;
  isAwaitingApproval: boolean;
  isRunning: boolean;
  onArchive: (task: AgentTask) => void;
  onDelete: (task: AgentTask) => void;
  onExport?: ((task: AgentTask) => Promise<string | null>) | undefined;
  onPin: (task: AgentTask) => void;
  onRename: (task: AgentTask) => void;
  projectName?: string;
  task: AgentTask;
}>;

export function getTaskRoute(projectId: string, taskId: string) {
  return projectId === TEMPORARY_TASK_SCOPE_ID
    ? { params: { taskId }, to: "/temporary/t/$taskId" as const }
    : { params: { projectId, taskId }, to: "/p/$projectId/t/$taskId" as const };
}

export function ActiveTaskLink({ task, active, projectName }: Readonly<{ task: SidebarActiveTask; active: boolean; projectName: string }>) {
  const { t } = useTranslation("workbench");
  return <SidebarActiveTaskRow task={task} active={active} projectName={projectName}
    labels={{ approval: t("sidebar.taskApproval"), input: t("sidebar.taskInput"), running: t("sidebar.taskRunning") }}
    renderLink={props => <TaskRouteLink {...props} {...getTaskRoute(task.projectId, task.id)} />} />;
}

export function TaskLink({
  active,
  attention,
  isActionPending: actionPending,
  isAwaitingApproval,
  isRunning,
  onArchive,
  onDelete,
  onExport,
  onPin,
  onRename,
  projectName,
  task,
}: TaskLinkProps) {
  const { t } = useTranslation("workbench");
  const workspace = useSplitWorkspace();
  const pane = { projectId: task.projectId, taskId: task.id };
  const submissionError = useTaskPromptSubmission(taskPromptScope(task.projectId, task.id))?.error;
  if (workspace !== null && workspace.panes.length > 0)
    active = workspace.activeKey === splitPaneKey(pane);
  const taskRoute = getTaskRoute(task.projectId, task.id);
  const isActionPending = useTaskInteractionBlocked(task.projectId, task.id) || actionPending;

  return (
    <div className="group relative mr-1 min-w-0">
      <TaskRouteLink
        taskActive={active}
        className={`flex h-8 min-w-0 items-center gap-2 rounded-control px-2 text-body-small transition-colors ${
          active
            ? "bg-control-active font-medium text-foreground"
            : "text-muted-foreground hover:bg-control-hover hover:text-foreground"
        }`}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          if (workspace?.select(pane)) event.preventDefault();
        }}
        {...taskRoute}
      >
        <SidebarTaskLabel engine={taskEngine(task)} projectName={projectName} title={task.title} />
        <TaskStatusIndicator
          attention={attention}
          submissionFailed={submissionError !== undefined}
          isAwaitingApproval={isAwaitingApproval}
          isRunning={isRunning}
          updatedAt={task.updatedAt}
        />
      </TaskRouteLink>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label={t("sidebar.openTaskActions", { task: task.title })}
            className="task-actions absolute right-1 top-1 grid size-6 place-items-center rounded-control text-muted-foreground transition-colors hover:bg-control-hover hover:text-foreground focus-visible:opacity-100 focus-visible:shadow-focus"
            disabled={isActionPending}
            type="button"
          >
            <Ellipsis className="size-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <TaskActionMenu
          isPending={isActionPending}
          isRunning={isRunning || isAwaitingApproval}
          onExport={onExport === undefined ? undefined : () => onExport(task)}
          onArchive={() => {
            onArchive(task);
          }}
          onDelete={() => {
            onDelete(task);
          }}
          onPin={() => {
            onPin(task);
          }}
          onRename={() => {
            onRename(task);
          }}
          task={task}
        />
      </DropdownMenu>
    </div>
  );
}

type TaskStatusIndicatorProps = Readonly<{
  attention: TaskAttention;
  isAwaitingApproval: boolean;
  isRunning: boolean;
  updatedAt: string;
  submissionFailed?: boolean;
}>;

const taskStatusLabelKey = {
  approval: "sidebar.taskApproval",
  input: "sidebar.taskInput",
  running: "sidebar.taskRunning",
  completed: "sidebar.taskComplete",
} as const;

export function TaskStatusIndicator({
  attention,
  isAwaitingApproval,
  isRunning,
  updatedAt,
  submissionFailed = false,
}: TaskStatusIndicatorProps) {
  const { t } = useTranslation("workbench");
  const kind = resolveSidebarTaskStatus({
    attention,
    isAwaitingApproval,
    isRunning,
    submissionFailed,
  });

  if (kind === null) {
    return (
      <span className="task-age task-status ml-auto shrink-0 text-caption text-subtle-foreground">
        {formatTaskAge(updatedAt)}
      </span>
    );
  }

  const label =
    kind === "failed"
      ? t(submissionFailed ? "sidebar.taskSubmissionFailed" : "sidebar.taskIncomplete")
      : t(taskStatusLabelKey[kind]);
  return <SidebarStatusBadge className="task-status ml-auto" kind={kind} label={label} />;
}

type TaskActionMenuProps = Readonly<{
  isRunning?: boolean;
  isPending: boolean;
  onArchive: () => void;
  onDelete: () => void;
  onExport?: (() => Promise<string | null>) | undefined;
  onPin: () => void;
  onRename: () => void;
  task: AgentTask;
}>;

const taskActionClassName = "h-8 w-full text-left text-foreground";

export function TaskActionMenu({
  isPending: actionPending,
  isRunning,
  onArchive,
  onDelete,
  onExport,
  onPin,
  onRename,
  task,
}: TaskActionMenuProps) {
  const { t } = useTranslation("workbench");
  const isPending = useTaskInteractionBlocked(task.projectId, task.id) || actionPending;
  const submitting = useTaskPromptPending(task.projectId, task.id);
  const managementDisabled = isPending || isRunning === true || submitting;
  const workspace = useSplitWorkspace();
  const pane = { projectId: task.projectId, taskId: task.id };
  const splitAction = getSplitAction(workspace, pane);
  return (
    <DropdownMenuContent
      align="start"
      aria-label={t("sidebar.taskActions", { task: task.title })}
      aria-labelledby={undefined}
      className="w-40"
    >
      {splitAction !== null ? (
        <DropdownMenuItem
          className={taskActionClassName}
          disabled={isPending || splitAction !== "add"}
          onSelect={() => workspace?.add(pane)}
        >
          <PanelsTopLeft className="size-3.5" aria-hidden="true" />
          {t(`split.${splitAction}`)}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem className={taskActionClassName} disabled={isPending} onSelect={onPin}>
        <Pin className="size-3.5" aria-hidden="true" />
        {task.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
      </DropdownMenuItem>
      <DropdownMenuItem className={taskActionClassName} disabled={isPending} onSelect={onRename}>
        <Pencil className="size-3.5" aria-hidden="true" />
        {t("sidebar.rename")}
      </DropdownMenuItem>
      <DropdownMenuItem
        className={taskActionClassName}
        disabled={isPending}
        onSelect={() =>
          copyTaskSessionId(
            nativeClient.readTaskSessionId(task.projectId, task.id),
            {
              unavailable: t("sidebar.taskSessionIdUnavailable"),
              failed: t("sidebar.copyTaskSessionIdFailed"),
            },
            (text) => text.then(copyText),
          )
        }
      >
        <Copy className="size-3.5" aria-hidden="true" />
        {t("sidebar.copyTaskSessionId")}
      </DropdownMenuItem>
      <ConversationExportMenuItem
        taskKey={JSON.stringify([task.projectId, task.id])}
        disabled={isPending}
        onExport={onExport}
        className={taskActionClassName}
        labels={{
          export: t("sidebar.exportConversation"),
          exporting: t("sidebar.exportingConversation"),
          succeeded: t("sidebar.conversationExported"),
          failed: t("sidebar.conversationExportFailed"),
        }}
      />
      <DropdownMenuSeparator />
      <DropdownMenuItem className={taskActionClassName} disabled={managementDisabled} onSelect={onArchive}>
        <Archive className="size-3.5" aria-hidden="true" />
        {t("sidebar.archive")}
      </DropdownMenuItem>
      <DropdownMenuItem
        className={`${taskActionClassName} text-danger`}
        disabled={managementDisabled}
        onSelect={onDelete}
      >
        <Trash2 className="size-3.5" aria-hidden="true" />
        {t("sidebar.deletePermanently")}
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}
