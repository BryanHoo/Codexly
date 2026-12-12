import { displayError } from "@codexly/frontend-core/action-feedback";
import { toast } from "./notifications.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AcpPlanHistory as History } from "@codexly/protocol/acp-plan-api";
import type { AcpPlanUiClient, PlanLabels } from "./acp-plan-contract.js";
import { Button } from "./button.js";
import { ExternalLink, History as HistoryIcon, RefreshCw } from "lucide-react";
export type OpenAcpPlanTask = (
  projectId: string,
  taskId: string,
  signal: AbortSignal,
) => Promise<void>;
interface Props {
  client: Pick<AcpPlanUiClient, "readAcpPlanHistory" | "subscribeAcpPlans">;
  id: string;
  name: string;
  labels: PlanLabels;
  language?: string;
  onOpenTask: OpenAcpPlanTask;
  onClose?: () => void;
}
/** 只在用户打开时读取有限运行摘要；关闭取消读取，不能借未知状态发起新任务。 */
export function AcpPlanHistory({
  client,
  id,
  name,
  labels: l,
  language,
  onOpenTask,
  onClose,
}: Props) {
  const [history, setHistory] = useState<History>();
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  const query = useRef<AbortController | undefined>(undefined);
  const refreshQueued = useRef(false);
  const navigation = useRef<AbortController | undefined>(undefined);
  const load = useCallback(
    async function readHistory(background = false): Promise<void> {
      if (background && query.current) {
        refreshQueued.current = true;
        return;
      }
      // await 期间外部事件可能重新置位；读取函数获取最新的失效信号。
      const needsRefresh = () => refreshQueued.current;
      refreshQueued.current = false;
      query.current?.abort();
      const request = new AbortController();
      query.current = request;
      setLoading(true);
      setError("");
      try {
        const result = await client.readAcpPlanHistory(id, { signal: request.signal });
        if (active.current && !request.signal.aborted) setHistory(result);
      } catch (cause) {
        if (active.current && !request.signal.aborted) setError(displayError(cause, language));
      } finally {
        if (active.current && query.current === request) {
          query.current = undefined;
          setLoading(false);
          if (needsRefresh()) void readHistory(true);
        }
      }
    },
    [client, id, language],
  );
  useEffect(() => {
    active.current = true;
    const unsubscribe = client.subscribeAcpPlans(() => {
      void load(true);
    });
    void load(true);
    return () => {
      active.current = false;
      query.current?.abort();
      query.current = undefined;
      refreshQueued.current = false;
      unsubscribe();
      navigation.current?.abort();
    };
  }, [client, load]);
  const open = async (taskId: string) => {
    if (!history || navigation.current) return;
    const request = new AbortController();
    navigation.current = request;
    setOpening(true);
    setError("");
    try {
      await onOpenTask(history.projectId, taskId, request.signal);
    } catch (cause) {
      if (active.current && !request.signal.aborted) toast.error(displayError(cause, language));
    } finally {
      if (navigation.current === request) {
        navigation.current = undefined;
        if (active.current) setOpening(false);
      }
    }
  };
  const refresh = (
    <Button
      size="sm"
      variant="ghost"
      disabled={loading || opening}
      onClick={() => {
        void load();
      }}
    >
      <RefreshCw className={loading ? "animate-spin" : undefined} aria-hidden="true" />
      {l.refreshHistory}
    </Button>
  );
  const content = (
    <div className="scheduled-task-runs">
      <div className="scheduled-task-runs__header">
        <h3>
          <HistoryIcon aria-hidden="true" />
          {l.history}
          {history ? <span>{history.data.length}</span> : null}
        </h3>
        {onClose ? null : refresh}
      </div>
      {loading ? (
        <p role="status" className="scheduled-task-banner">
          {l.loading}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="scheduled-task-banner scheduled-task-banner--danger break-words">
          {error}
        </p>
      ) : null}
      {history && !history.data.length ? <p>{l.noRuns}</p> : null}
      {history && history.data.length > 0 ? (
        <ol className="scheduled-task-runs__list">
          {history.data.map((run) => (
            <li
              key={run.runId}
              className="scheduled-task-run acp-plan-run"
              data-status={run.status}
            >
              <span className="scheduled-task-run__status">{l[run.status]}</span>
              <time className="min-w-0 break-words text-caption">
                {new Date(run.claimedAt).toLocaleString(language)} · {l.definitionRevision}{" "}
                {run.definitionRevision}
              </time>
              {run.taskId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={opening}
                  onClick={() => {
                    if (run.taskId) void open(run.taskId);
                  }}
                >
                  <ExternalLink aria-hidden="true" />
                  {l.openTask}
                </Button>
              ) : null}
              {run.error ? (
                <p className="acp-plan-run-error whitespace-pre-wrap break-words">{run.error}</p>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
  if (!onClose) return content;
  return (
    <section className="scheduled-task-editor" aria-label={l.history}>
      <div className="scheduled-task-editor__toolbar">
        <h2 className="scheduled-task-editor__title">{name}</h2>
        <div className="scheduled-task-editor__actions">
          {refresh}
          <Button size="sm" variant="outline" onClick={onClose}>
            {l.close}
          </Button>
        </div>
      </div>
      <div className="scheduled-task-editor__body">{content}</div>
    </section>
  );
}
