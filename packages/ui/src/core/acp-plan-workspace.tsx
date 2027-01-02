import type { useAcpPlanList } from "./acp-plan-list.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "./dropdown-menu.js";
import { displayError } from "@codexly/frontend-core/action-feedback";
import { toast } from "./notifications.js";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { v4 as createUuid } from "uuid";
import { CalendarClock, Plus, RefreshCw } from "lucide-react";
import { agentEngineName, TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { LoadingSkeleton } from "./loading-skeleton.js";
import { AcpPlanListRow } from "./acp-plan-list-row.js";
import { ScheduledTaskSearchInput } from "./scheduled-task-search-input.js";
import type { AcpPlanEditorHandle } from "./acp-plan-editor.js";
import "./acp-plan-workspace.css";
import type { AcpPlanPage, AcpPlanView } from "@codexly/protocol/acp-plan-api";
import { Button } from "./button.js";
import type { OpenAcpPlanTask } from "./acp-plan-history.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./dialog.js";
import {
  planLabels,
  type AcpPlanUiClient,
  type AcpPlanScheduleField,
  type AcpPlanPromptProps,
} from "./acp-plan-contract.js";
// 表单、配置控件和编辑会话只在用户打开计划后加载。
const AcpPlanEditor = lazy(() =>
  import("./acp-plan-editor.js").then((module) => ({ default: module.AcpPlanEditor })),
);
const AcpPlanHistory = lazy(() =>
  import("./acp-plan-history.js").then((module) => ({ default: module.AcpPlanHistory })),
);
const filters = ["all", "active", "inactive"] as const;

interface PlanTarget {
  id: string;
  connectionId: string | undefined;
  name: string;
  client: AcpPlanUiClient;
  onOpenTask: OpenAcpPlanTask;
  projectId: string;
  projects: readonly { id: string; name: string }[];
  preview: ComponentProps<AcpPlanScheduleField>["preview"];
  renderPrompt: (props: AcpPlanPromptProps) => ReactNode;
}
export type AcpPlanSource = PlanTarget & ReturnType<typeof useAcpPlanList>;
type Plan = AcpPlanPage["data"][number];
interface Props {
  sources: readonly AcpPlanSource[];
  serverFilter: ReactNode;
  chooseSource: boolean;
  renderInSource: (connectionId: string | undefined, children: ReactNode) => ReactNode;
  language: string;
  ScheduleField: AcpPlanScheduleField;
}
export function AcpPlanWorkspace({
  sources,
  serverFilter,
  chooseSource,
  renderInSource,
  language,
  ScheduleField,
}: Props) {
  const l = language.startsWith("en") ? planLabels.en : planLabels["zh-CN"];
  const [operationPending, setOperationPending] = useState(false);
  const [editor, setEditor] = useState<{ id: string; source: PlanTarget; view?: AcpPlanView }>();
  const [removing, setRemoving] = useState<{ row: Plan; source: AcpPlanSource }>();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const editorHandle = useRef<AcpPlanEditorHandle>(null);
  const [history, setHistory] = useState<{ id: string; name: string; source: PlanTarget }>();
  const controller = useRef<AbortController | undefined>(undefined);
  const active = useRef(true);
  const lock = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);
  // 筛选只影响列表。详情保留打开时的服务身份，不能让切换筛选把保存、运行或历史定位转到另一台主机。
  const target = editor?.source ?? history?.source;
  const current = sources.find((item) => item.id === target?.id);
  const source = current ?? target;
  const edit = async (owner: PlanTarget, id: string) => {
    if (lock.current) return;
    lock.current = true;
    // 离开确认通过后卸载旧详情，防止新详情加载期间继续修改即将替换的草稿。
    setEditor(undefined);
    setHistory(undefined);
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setOperationPending(true);
    try {
      const view = await owner.client.readAcpPlan(id, { signal: request.signal });
      if (active.current && !request.signal.aborted) {
        setEditor({ id, view, source: owner });
      }
    } catch (cause) {
      if (active.current && !request.signal.aborted) toast.error(displayError(cause, language));
    } finally {
      lock.current = false;
      if (active.current && !request.signal.aborted) setOperationPending(false);
    }
  };
  const remove = async () => {
    if (!removing || lock.current) return;
    lock.current = true;
    setOperationPending(true);
    const request = new AbortController();
    controller.current = request;
    try {
      await removing.source.client.deleteAcpPlan(removing.row.scheduleId, removing.row.revision, {
        signal: request.signal,
        idempotencyKey: createUuid(),
      });
      if (active.current) {
        setRemoving(undefined);
        if (editor?.source.id === removing.source.id && editor.id === removing.row.scheduleId)
          setEditor(undefined);
        if (history?.source.id === removing.source.id && history.id === removing.row.scheduleId)
          setHistory(undefined);
        await removing.source.load();
      }
    } catch (cause) {
      if (active.current && !request.signal.aborted) {
        toast.error(displayError(cause, language));
        setRemoving(undefined);
      }
    } finally {
      lock.current = false;
      if (active.current) setOperationPending(false);
    }
  };
  const count = sources.reduce((total, item) => total + item.page.data.length, 0);
  const listPending = sources.some((item) => item.listPending);
  const listFailed = sources.some((item) => item.listError);
  const term = search.trim().toLocaleLowerCase();
  const rows = sources.flatMap((owner) => {
    const names = new Map(owner.projects.map((project) => [project.id, project.name]));
    return owner.page.data.flatMap((row) => {
      if (filter !== "all" && row.enabled !== (filter === "active")) return [];
      const label =
        row.projectId === TEMPORARY_TASK_SCOPE_ID
          ? l.temporary
          : (names.get(row.projectId) ?? row.projectId);
      const projectName = owner.name ? `${owner.name} · ${label}` : label;
      if (
        term &&
        !`${row.name} ${projectName} ${agentEngineName(row.engine)}`
          .toLocaleLowerCase()
          .includes(term)
      )
        return [];
      return [{ owner, row, projectName }];
    });
  });
  // 列表切换和查看历史统一交给右栏处理草稿取舍。
  const leaveEditor = (next: () => void) => {
    if (editorHandle.current) editorHandle.current.leave(next);
    else next();
  };
  const showHistory = (owner: PlanTarget, id: string, name: string) => {
    leaveEditor(() => {
      setEditor(undefined);
      setHistory({ id, name, source: owner });
    });
  };

  const create = (owner: PlanTarget) => {
    leaveEditor(() => {
      setHistory(undefined);
      setEditor({ id: createUuid(), source: owner });
    });
  };
  const selectedView = editor?.view;
  return (
    <section className="scheduled-tasks acp-plan-workspace" aria-label={l.title}>
      <aside className="scheduled-task-list">
        <div className="scheduled-task-list__header">
          <div>
            <h2>{l.title}</h2>
            <span>{count}</span>
          </div>
          {serverFilter}
          {chooseSource ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label={l.create}
                  size="icon-toolbar"
                  disabled={operationPending || !sources.length}
                >
                  <Plus aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {sources.map((owner) => (
                  <DropdownMenuItem
                    key={owner.id}
                    onSelect={() => {
                      create(owner);
                    }}
                  >
                    {owner.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              aria-label={l.create}
              size="icon-toolbar"
              disabled={operationPending || !sources[0]}
              onClick={() => {
                if (sources[0]) create(sources[0]);
              }}
            >
              <Plus aria-hidden="true" />
            </Button>
          )}
        </div>
        <div className="scheduled-task-filters" role="group" aria-label={l.filter}>
          {filters.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => {
                setFilter(value);
              }}
            >
              {l[value]}
            </button>
          ))}
        </div>
        <ScheduledTaskSearchInput
          clearLabel={l.clear}
          label={l.search}
          onChange={setSearch}
          value={search}
        />
        <div className="scheduled-task-list__items">
          {sources.map(
            (item) =>
              item.listError && (
                <p
                  key={item.id}
                  role="alert"
                  className="scheduled-task-banner scheduled-task-banner--danger break-words"
                >
                  {item.name && `${item.name} · `}
                  {item.listError}
                </p>
              ),
          )}
          {listPending && count === 0 ? <LoadingSkeleton label={l.loading} /> : null}
          {!listPending && !listFailed && rows.length === 0 ? (
            <div className="scheduled-task-list__empty">
              <CalendarClock aria-hidden="true" />
              <span>{term || filter !== "all" ? l.noMatches : l.empty}</span>
            </div>
          ) : null}
          {rows.map(({ owner, row, projectName }) => {
            const selected =
              owner.id === source?.id && row.scheduleId === (editor?.id ?? history?.id);
            return (
              <AcpPlanListRow
                key={`${owner.id}:${row.scheduleId}`}
                row={row}
                selected={selected}
                disabled={operationPending}
                projectName={projectName}
                language={language}
                labels={l}
                onEdit={() => {
                  if (!selected || !editor)
                    leaveEditor(() => {
                      void edit(owner, row.scheduleId);
                    });
                }}
                onHistory={() => {
                  showHistory(owner, row.scheduleId, row.name);
                }}
                onRemove={() => {
                  const ask = () => {
                    setRemoving({ source: owner, row });
                  };
                  if (selected && editor) leaveEditor(ask);
                  else ask();
                }}
              />
            );
          })}
          {sources.map(
            (item) =>
              item.page.nextCursor && (
                <Button
                  key={item.id}
                  size="sm"
                  variant="ghost"
                  className="acp-plan-list-more"
                  disabled={item.listPending || operationPending}
                  onClick={() => {
                    if (item.page.nextCursor) void item.load(item.page.nextCursor);
                  }}
                >
                  {l.more}
                  {item.name && ` · ${item.name}`}
                </Button>
              ),
          )}
        </div>
        <div className="acp-plan-list-actions">
          <Button
            size="sm"
            variant="ghost"
            disabled={operationPending}
            onClick={() => {
              for (const item of sources) if (!item.listPending) void item.load();
            }}
          >
            <RefreshCw className={listPending ? "animate-spin" : undefined} aria-hidden="true" />
            {l.refresh}
          </Button>
        </div>
      </aside>
      <Suspense
        fallback={
          <div className="scheduled-task-welcome" role="status">
            {l.loading}
          </div>
        }
      >
        {editor && source ? (
          renderInSource(
            source.connectionId,
            <AcpPlanEditor
              language={language}
              key={`${source.id}:${editor.id}`}
              serverName={source.name}
              ref={editorHandle}
              id={editor.id}
              {...(selectedView
                ? {
                    view: selectedView,
                    runHistory: (
                      <AcpPlanHistory
                        client={source.client}
                        id={editor.id}
                        name={selectedView.definition.name}
                        labels={l}
                        language={language}
                        onOpenTask={source.onOpenTask}
                      />
                    ),
                  }
                : {})}
              projectId={source.projectId}
              projects={source.projects}
              client={source.client}
              labels={l}
              ScheduleField={ScheduleField}
              preview={source.preview}
              renderPrompt={source.renderPrompt}
              onClose={() => {
                setEditor(undefined);
              }}
              onSaved={(view) => {
                setEditor({ id: editor.id, view, source });
                void current?.load(undefined, true);
              }}
            />,
          )
        ) : history && source ? (
          renderInSource(
            source.connectionId,
            <AcpPlanHistory
              key={`${source.id}:${history.id}`}
              client={source.client}
              id={history.id}
              name={source.name ? `${source.name} · ${history.name}` : history.name}
              labels={l}
              language={language}
              onOpenTask={source.onOpenTask}
              onClose={() => {
                setHistory(undefined);
              }}
            />,
          )
        ) : operationPending ? (
          <div className="scheduled-task-welcome" role="status">
            {l.loading}
          </div>
        ) : (
          <div className="scheduled-task-welcome">
            <CalendarClock aria-hidden="true" />
            <h2>{l.welcome}</h2>
            <p>{l.welcomeHint}</p>
          </div>
        )}
      </Suspense>
      <Dialog
        open={!!removing}
        onOpenChange={(open) => {
          if (!open && !operationPending) setRemoving(undefined);
        }}
      >
        <DialogContent closeLabel={l.close} closeDisabled={operationPending}>
          <DialogHeader>
            <DialogTitle>{l.removeTitle}</DialogTitle>
            <DialogDescription>
              {removing?.source.name && (
                <span className="block font-medium">
                  {removing.source.name} · {removing.row.name}
                </span>
              )}
              {l.removeHint}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              disabled={operationPending}
              onClick={() => {
                setRemoving(undefined);
              }}
            >
              {l.cancel}
            </Button>
            <Button
              variant="destructive"
              disabled={operationPending}
              onClick={() => {
                void remove();
              }}
            >
              {l.remove}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
