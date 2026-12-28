import { isAcpSubagentItemId } from "@codexly/frontend-core/acp-subagent-presentation";
import { inspectorOverlayQuery } from "@codexly/frontend-core/workbench-panel-breakpoints";
import { Bot, ChevronDown, ChevronRight } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useState,
  useSyncExternalStore,
} from "react";
import {
  needsAttention,
  subagentIndex,
  summarizeSubagents,
  type SubagentState,
  type SubagentContextEntry,
  type SubagentSelection,
} from "@codexly/frontend-core/subagents";
import { formatSubagentModel } from "@codexly/frontend-core/subagent-operation";
import type { SubagentStatus } from "@codexly/frontend-core/acp-subagent-presentation";
import { InspectorSection } from "../core/inspector-section.js";
import { TraceStatusIcon, type TraceStatus } from "../core/trace-status.js";
import { useAgentTranslation, type AgentTranslate } from "./locale.js";

type OpenSubagent = (selection: SubagentSelection) => void;
export const OpenSubagentContext = createContext<OpenSubagent | null>(null);
const noSubscription = () => () => undefined;
export function useSubagentIndex(
  store:
    | {
        subscribe: (listener: () => void) => () => void;
        getState: () => SubagentState;
      }
    | undefined,
) {
  const read = () => store && subagentIndex(store.getState());
  return useSyncExternalStore(store?.subscribe ?? noSubscription, read, read);
}

export const subagentStatusIcons: Record<SubagentStatus, TraceStatus> = {
  completed: "completed",
  running: "running",
  pending: "pending",
  failed: "error",
  declined: "denied",
  interrupted: "denied",
  cancelled: "denied",
  waiting: "waiting",
  approval: "waiting",
  answer: "waiting",
  idle: "pending",
  unknown: "pending",
  dispatched: "pending",
};

function subagentName(entry: SubagentContextEntry, t: AgentTranslate) {
  const name = entry.nickname?.slice(0, 100).trim();
  if (name) return name;
  const prompt = entry.prompt?.slice(0, 100).split("\n", 1)[0]?.trim();
  if (prompt) return prompt;
  return t("subagent.defaultName", { index: entry.index ?? 1 });
}

function SubagentRow({
  entry,
  open,
  inspector = false,
  single = false,
}: {
  entry: SubagentContextEntry;
  open: OpenSubagent | null;
  inspector?: boolean;
  single?: boolean;
}) {
  const { t } = useAgentTranslation();
  const name = subagentName(entry, t);
  const status = t("subagent.states." + entry.status);
  // 只订阅可见行对应的工具，进度更新不刷新整条时间线或触发历史重建。
  const progress = entry.status === "running" ? entry.progress : undefined;
  const readProgress = () => {
    const item = progress?.peek();
    return item?.type === "tool"
      ? (item.progress ?? (isAcpSubagentItemId(item.id) ? item.name : undefined))?.slice(0, 240)
      : undefined;
  };
  const activity = useSyncExternalStore(
    progress?.subscribe ?? noSubscription,
    readProgress,
    readProgress,
  );
  const preview =
    entry.status === "dispatched" && !entry.prompt
      ? t("subagent.receipt")
      : (activity ?? entry.message ?? entry.prompt);
  const metadata = [
    inspector && entry.model && formatSubagentModel(entry.model),
    inspector && entry.reasoningEffort,
    entry.attention && t("subagent.attention"),
    preview !== name && preview?.slice(0, 240),
  ]
    .filter(Boolean)
    .join(" · ");
  const tone =
    entry.status === "failed"
      ? "text-danger"
      : needsAttention(entry)
        ? "text-warning"
        : entry.status === "completed"
          ? "text-task-completed"
          : "text-muted-foreground";
  const description = useId();
  return (
    <button
      type="button"
      disabled={!open}
      aria-haspopup={open ? "dialog" : undefined}
      aria-label={
        inspector
          ? t("inspector.subagentOutput", { nickname: name })
          : t("subagent.details", { name })
      }
      aria-describedby={description}
      className="flex min-h-10 w-full min-w-0 items-center gap-2 rounded-control px-1.5 py-1.5 text-left text-body-small enabled:hover:bg-control-hover focus-visible:shadow-focus focus-visible:outline-none"
      data-status={entry.status === "running" ? "in_progress" : entry.status}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        open?.(entry);
      }}
    >
      <TraceStatusIcon status={subagentStatusIcons[entry.status]} className={tone} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">
          {single && (entry.nickname || entry.prompt) ? t("subagent.label") + " · " : null}
          {name}
        </span>
        {metadata ? (
          <span className="block truncate text-caption text-muted-foreground">{metadata}</span>
        ) : null}
      </span>
      <span id={description} className={"shrink-0 text-caption " + tone}>
        {status}
      </span>
      {open ? (
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      ) : null}
    </button>
  );
}

/** 普通成员只占三行。阻塞项始终保留入口，完整执行记录只在详情挂载。 */
export function SubagentGroup({ entries }: { entries: readonly SubagentContextEntry[] }) {
  const { t } = useAgentTranslation();
  const open = useContext(OpenSubagentContext);
  const [manual, setManual] = useState<boolean>();
  const [all, setAll] = useState(false);
  const single = entries.length === 1;
  const expanded =
    single ||
    (manual ?? entries.some((entry) => entry.status !== "completed" || needsAttention(entry)));
  const ordinary = entries.filter((entry) => !needsAttention(entry));
  const limit = 3;
  // 优先保留运行中的成员，再按派发顺序渲染，避免行随一次状态更新来回跳动。
  const prioritized = ordinary
    .filter((entry) => entry.status === "running")
    .concat(ordinary.filter((entry) => entry.status !== "running"));
  const visible = new Set(all ? ordinary : prioritized.slice(0, limit));
  const id = useId();
  return (
    <div data-subagent="" className="min-w-0">
      {!single ? (
        <button
          type="button"
          disabled={!ordinary.length}
          aria-expanded={ordinary.length ? expanded : undefined}
          aria-controls={id}
          className="flex min-h-10 w-full items-center gap-1.5 rounded-control px-1.5 text-left text-body-small enabled:hover:bg-control-hover focus-visible:shadow-focus focus-visible:outline-none"
          onClick={() => {
            setManual(!expanded);
          }}
        >
          <Bot aria-hidden className="size-4 shrink-0" />
          <span className="shrink-0 font-medium">
            {t("subagent.count", { count: entries.length })}
          </span>
          <span
            className="ms-auto text-right text-caption text-muted-foreground"
            aria-live="polite"
          >
            {summarizeSubagents(entries, t)}
          </span>
          {!ordinary.length ? null : expanded ? (
            <ChevronDown aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5 shrink-0" />
          )}
        </button>
      ) : null}
      <div id={id}>
        {entries.map((entry) =>
          needsAttention(entry) || (expanded && visible.has(entry)) ? (
            <div key={entry.origin}>
              <SubagentRow entry={entry} open={open} single={single} />
              {entry.attention ? (
                <div className="ms-4 border-s border-separator ps-2">
                  {blockedChildren(entry).map((child) => (
                    <SubagentRow key={child.origin} entry={child} open={open} />
                  ))}
                </div>
              ) : null}
            </div>
          ) : null,
        )}
      </div>
      {expanded && ordinary.length > limit ? (
        <button
          type="button"
          className="min-h-9 rounded-control px-2 text-caption text-muted-foreground hover:bg-control-hover focus-visible:shadow-focus"
          aria-expanded={all}
          aria-controls={id}
          onClick={() => {
            setAll(!all);
          }}
        >
          {all ? t("subagent.less") : t("subagent.more", { count: ordinary.length - limit })}
        </button>
      ) : null}
    </div>
  );
}

// 仅把需要处理的后代带到主对话，用户无需逐层打开对话框。
function blockedChildren(entry: SubagentContextEntry): SubagentContextEntry[] {
  return (entry.children ?? []).flatMap((child) => [
    ...(needsAttention(child, false) ? [child] : []),
    ...(child.attention ? blockedChildren(child) : []),
  ]);
}

function SubagentBranch({
  entry,
  open,
  depth = 0,
}: {
  entry: SubagentContextEntry;
  open: OpenSubagent;
  depth?: number;
}) {
  const { t } = useAgentTranslation();
  const [expanded, setExpanded] = useState(true);
  return (
    <div className="min-w-0">
      <div className={entry.children?.length ? "flex items-center" : "flex items-center ps-7"}>
        {entry.children?.length ? (
          <button
            type="button"
            className="grid size-7 shrink-0 place-items-center rounded-control hover:bg-control-hover focus-visible:shadow-focus"
            aria-expanded={expanded}
            aria-label={subagentName(entry, t) + " · " + t("subagent.children")}
            onClick={() => {
              setExpanded(!expanded);
            }}
          >
            {expanded ? (
              <ChevronDown aria-hidden className="size-4" />
            ) : (
              <ChevronRight aria-hidden className="size-4" />
            )}
          </button>
        ) : null}
        <SubagentRow entry={entry} open={open} inspector />
      </div>
      {expanded && entry.children ? (
        <div className={depth < 3 ? "ms-4 min-w-0 border-s border-separator" : "min-w-0"}>
          {entry.children.map((child) => (
            <SubagentBranch depth={depth + 1} key={child.origin} entry={child} open={open} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function memberCount(entries: readonly SubagentContextEntry[]): number {
  return entries.reduce(
    (count, entry) => count + 1 + (entry.children ? memberCount(entry.children) : 0),
    0,
  );
}

export function SubagentSection({
  onOpenSubagent,
  subagents,
}: {
  onOpenSubagent: OpenSubagent;
  subagents: readonly SubagentContextEntry[];
}) {
  const { t } = useAgentTranslation();
  const title = t("inspector.subagents");
  return (
    <InspectorSection
      title={title}
      icon={<Bot className="size-3.5" />}
      action={
        <span className="inspector-count-pill">
          {t("inspector.subagentCount", { count: memberCount(subagents) })}
        </span>
      }
    >
      <section aria-label={title}>
        {subagents.map((entry) => (
          <SubagentBranch key={entry.origin ?? entry.taskId} entry={entry} open={onOpenSubagent} />
        ))}
      </section>
    </InspectorSection>
  );
}

/** 保留原请求组件及队列顺序。ACP 工具审批卡自带来源，只有其他请求需要补充来源。 */
export function SubagentRequest({
  request,
  children,
}: {
  request: {
    type: string;
    requestId: string;
    acpSubagent?: { title?: string };
    acpOptions?: readonly unknown[];
  };
  children: ReactNode;
}) {
  const source = request.acpSubagent;
  if (!source) return children;
  return (
    <div
      data-request-id={request.requestId}
      tabIndex={-1}
      role="group"
      aria-label={source.title}
      className="min-w-0 rounded-control focus:shadow-focus focus:outline-none"
    >
      {source.title && !request.acpOptions ? (
        <div className="mb-1 flex items-center gap-1.5 px-1 text-caption text-muted-foreground">
          <Bot aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{source.title}</span>
        </div>
      ) : null}
      {children}
    </div>
  );
}

// 定位到当前工作台已有的请求卡片，保留队列顺序和原有审批权限，不在详情复制决策按钮。
export function focusSubagentRequest(
  shell: HTMLElement | null,
  id: string,
  setInspectorOpen: (open: boolean) => void,
) {
  if (!shell) return;
  // 分屏检查栏可能通过 Portal 挂在外层工作台，内层壳的 DOM 属性不能代表抽屉状态。
  if (window.matchMedia(inspectorOverlayQuery).matches) setInspectorOpen(false);
  const target = Array.from(shell.querySelectorAll<HTMLElement>("[data-request-id]")).find(
    (el) => el.dataset["requestId"] === id,
  );
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest" });
}
