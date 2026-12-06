import { AlertTriangle, CircleAlert, Info, X } from "lucide-react";
import { useMemo, type ComponentType } from "react";
import { Button } from "../core/button.js";
import { createPersistentDismissals } from "../core/persistent-dismissals.js";
import { Task, TaskContent, TaskItem, TaskTrigger } from "./task.js";

type CompactionStatus = "in_progress" | "completed" | "failed" | "cancelled" | "unknown";

export function AcpCompactionRow({
  status,
  turnRunning,
  label,
  summary,
  error,
  Summary,
}: Readonly<{
  status: string;
  turnRunning: boolean;
  label: (status: CompactionStatus) => string;
  summary: string;
  error?: string | undefined;
  Summary: ComponentType<{ children: string; mode: "streaming" | "static" }>;
}>) {
  // 历史只有开始状态时显示通用边界，避免回合结束后仍显示运行中的动画。
  const state =
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    (status === "in_progress" && turnRunning)
      ? status
      : "unknown";
  return (
    <Task
      collapsible={Boolean(summary || error)}
      status={
        state === "failed" || state === "cancelled"
          ? "error"
          : state === "unknown"
            ? "pending"
            : state
      }
    >
      <TaskTrigger title={label(state)} />
      {summary || error ? (
        <TaskContent>
          {error ? (
            <TaskItem>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{error}</p>
            </TaskItem>
          ) : null}
          {summary ? (
            <TaskItem>
              <Summary mode={state === "in_progress" ? "streaming" : "static"}>{summary}</Summary>
            </TaskItem>
          ) : null}
        </TaskContent>
      ) : null}
    </Task>
  );
}

export function AcpSessionNoticeRow({
  title,
  description,
  severity,
  dismissLabel,
  onDismiss,
}: Readonly<{
  title: string;
  description?: string | undefined;
  severity?: string | undefined;
  dismissLabel: string;
  onDismiss: () => void;
}>) {
  const Icon = severity === "error" ? CircleAlert : severity === "warning" ? AlertTriangle : Info;
  const tone =
    severity === "error"
      ? "border-danger text-danger"
      : severity === "warning"
        ? "border-warning text-warning"
        : "border-separator-strong text-muted-foreground";
  return (
    <div className={`flex items-start gap-2 border-l-2 px-3 py-2 text-label leading-5 ${tone}`}>
      <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <div
        className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"
        role={severity === "error" ? "alert" : "status"}
      >
        <p className="font-medium text-foreground">{title}</p>
        {description ? <p>{description}</p> : null}
      </div>
      <Button
        aria-label={dismissLabel}
        variant="ghost"
        size="icon-sm"
        onClick={onDismiss}
        type="button"
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}

type SessionNotice = Readonly<{
  provider: string;
  taskId: string;
  payload: Readonly<{
    code: string;
    message: string;
    severity?: string | undefined;
    description?: string | undefined;
  }>;
}>;

function noticeDismissalId(projectId: string, notice: SessionNotice): string {
  const { message, severity, description } = notice.payload;
  // 事件流 ID 和序号可能重建。按任务与内容识别重复通知，仅保存摘要，避免存储原始日志。
  const identity = JSON.stringify([
    projectId,
    notice.taskId,
    notice.provider,
    severity,
    message,
    description,
  ]);
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < identity.length; index++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(identity.charCodeAt(index))) * 0x100000001b3n);
  }
  return hash.toString(16);
}

export function createAcpNoticeDismissals(
  read: (key: string) => string | null,
  write: (key: string, value: string) => void | Promise<void>,
) {
  const dismissals = createPersistentDismissals("codeagent:acp-notice-dismissed:v1:", read, write);
  return {
    dismiss(projectId: string, notice: SessionNotice) {
      return dismissals.dismiss(noticeDismissalId(projectId, notice));
    },
    useVisibleNotices<Notice extends SessionNotice>(projectId: string, notices: readonly Notice[]) {
      const revision = dismissals.useRevision();
      return useMemo(() => {
        void revision;
        return notices.filter(
          (notice) =>
            notice.payload.code !== "acp_notice" ||
            !dismissals.has(noticeDismissalId(projectId, notice)),
        );
      }, [projectId, notices, revision]);
    },
  };
}
