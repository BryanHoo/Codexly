import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, History, Paperclip, Play, Settings2, SlidersHorizontal } from "lucide-react";
import type { AcpScheduledConfigView, ScheduledTask } from "@codexly/protocol";
import { Button } from "./button.js";
import { AcpScheduledConfigDialog } from "./acp-scheduled-config-dialog.js";
import {
  scheduledConfigLabels,
  type AcpScheduledConfigClient,
} from "./acp-scheduled-config-contract.js";

type Plan = Pick<
  ScheduledTask,
  "id" | "name" | "projectId" | "projectName" | "prompt" | "runs" | "nextRunAtUnixMs" | "enabled"
>;

/** 历史计划只读投影复用原数据；ACP 配置独立保存，旧版仍能读取原计划与运行记录。 */
export function AcpScheduledTask({
  client,
  task,
  language,
  onRunNow,
  onOpenRun,
  onEnabledChange,
  openingRun,
  attachments = [],
}: Readonly<{
  client: AcpScheduledConfigClient;
  task: Plan;
  language?: string | undefined;
  onRunNow: (id: string) => Promise<void>;
  onOpenRun: (projectId: string, taskId: string) => void;
  onEnabledChange?: ((id: string, enabled: boolean) => void) | undefined;
  openingRun?: boolean | undefined;
  attachments?: readonly { id: string; name: string }[];
}>) {
  const labels = scheduledConfigLabels[language?.startsWith("en") ? "en" : "zh-CN"];
  const queryClient = useQueryClient();
  const key = ["scheduled-tasks", "acp-config", task.id] as const;
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => client.getAcpScheduledConfig(task.id, { signal }),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [editing, setEditing] = useState<AcpScheduledConfigView>();
  const [running, setRunning] = useState(false);
  const runBusy = useRef(false);
  const view = query.data;
  const canEdit =
    view?.projectId === task.projectId &&
    view.canEdit &&
    !task.runs.some((run) => ["running", "unknown", "cleanup_pending"].includes(run.status));
  const format = (value: number | null) =>
    value === null ? "—" : new Date(value).toLocaleString(language);
  return (
    <section className="scheduled-task-editor">
      <div className="scheduled-task-editor__toolbar">
        <h2 className="scheduled-task-editor__title">{task.name}</h2>
        <div className="scheduled-task-editor__actions">
          <Button
            size="sm"
            disabled={!canEdit || running || query.isFetching}
            variant="outline"
            onClick={() => {
              // 每次打开读取最新版本；取消后再开也必须能摆脱其他窗口写入前的旧缓存。
              void query.refetch({ cancelRefetch: false }).then((result) => {
                if (
                  !result.error &&
                  result.data?.canEdit &&
                  result.data.projectId === task.projectId
                )
                  setEditing(result.data);
              });
            }}
          >
            <Settings2 aria-hidden="true" />
            {labels.configure}
          </Button>
          {onEnabledChange ? (
            <Button
              size="sm"
              variant="outline"
              disabled={running || (!task.enabled && (!canEdit || !view.config))}
              onClick={() => {
                onEnabledChange(task.id, !task.enabled);
              }}
            >
              {task.enabled ? labels.disable : labels.enable}
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={!canEdit || !view.config || running}
            onClick={() => {
              if (runBusy.current) return;
              runBusy.current = true;
              setRunning(true);
              void onRunNow(task.id)
                .catch(() => {
                  // 运行由宿主的全局 MutationCache 通知，弹窗只负责释放提交锁。
                })
                .finally(() => {
                  runBusy.current = false;
                  setRunning(false);
                });
            }}
          >
            <Play aria-hidden="true" />
            {labels.run}
          </Button>
        </div>
      </div>
      <div className="scheduled-task-editor__body">
        {query.error ? (
          <div role="alert" className="scheduled-task-banner scheduled-task-banner--danger">
            <p>{query.error.message}</p>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void query.refetch();
              }}
            >
              {labels.retry}
            </Button>
          </div>
        ) : null}
        {view && !canEdit ? (
          <p role="status" className="scheduled-task-banner scheduled-task-banner--warning">
            {labels.blocked}
          </p>
        ) : null}
        {view && !view.config ? <p className="scheduled-task-banner">{labels.first}</p> : null}
        <div className="scheduled-task-prompt-card">
          <p className="whitespace-pre-wrap break-words">{task.prompt.text}</p>
          {attachments.length > 0 ? (
            <div className="scheduled-task-attachment-list">
              {attachments.map((attachment) => (
                <span className="scheduled-task-attachment-chip" key={attachment.id}>
                  <Paperclip className="size-3" aria-hidden="true" />
                  {attachment.name}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <section className="scheduled-task-section">
          <h3>
            <SlidersHorizontal aria-hidden="true" />
            {labels.agent}
          </h3>
          <div className="scheduled-task-fields">
            <div className="scheduled-task-info">
              <span>{task.projectName}</span>
              <span>
                {labels.next}: {format(task.nextRunAtUnixMs)}
              </span>
            </div>
          </div>
        </section>
        <div className="scheduled-task-runs">
          <h3>
            <History aria-hidden="true" />
            {labels.history}
            <span>{task.runs.length}</span>
          </h3>
          {task.runs.length === 0 ? (
            <p>{labels.none}</p>
          ) : (
            <div className="scheduled-task-runs__list">
              {task.runs.map((run) => (
                <div className="scheduled-task-run" key={run.id} data-status={run.status}>
                  <span className="scheduled-task-run__status">{labels[run.status]}</span>
                  <time>{format(run.startedAtUnixMs)}</time>
                  {run.taskId ? (
                    <Button
                      size="sm"
                      disabled={openingRun}
                      variant="ghost"
                      onClick={() => {
                        if (run.taskId) onOpenRun(task.projectId, run.taskId);
                      }}
                    >
                      <ExternalLink aria-hidden="true" />
                      {labels.open}
                    </Button>
                  ) : null}
                  {run.error ? (
                    <p className="acp-plan-run-error whitespace-pre-wrap break-words">
                      {run.error}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {editing ? (
        <AcpScheduledConfigDialog
          key={task.id}
          id={task.id}
          client={client}
          initial={editing}
          labels={labels}
          onClose={() => {
            setEditing(undefined);
          }}
          onSaved={async (result) => {
            // 取消可能仍在途的旧读取，防止成功保存后被旧响应覆盖缓存。
            await queryClient.cancelQueries({ queryKey: key, exact: true });
            queryClient.setQueryData(key, result);
            setEditing(undefined);
          }}
        />
      ) : null}
    </section>
  );
}
