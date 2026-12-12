import { TooltipLabel } from "../core/tooltip.js";
import {
  Bookmark,
  BookOpen,
  Bug,
  CalendarDays,
  ChevronDown,
  Compass,
  FlaskConical,
  GitPullRequestDraft,
  Lightbulb,
  MessageSquareCode,
  PencilLine,
} from "lucide-react";
import type { ReactNode } from "react";
import { useSavedPrompts } from "../core/saved-prompts-store.js";
import { Suggestion, Suggestions } from "./suggestion.js";

export type EmptyTimelineProjectOption = Readonly<{
  id: string;
  name: string;
}>;

export type EmptyTimelineSuggestionKind = keyof typeof suggestionIcons;

export type EmptyTimelineSuggestion = Readonly<{
  id: string;
  kind?: EmptyTimelineSuggestionKind;
  label: string;
  prompt: string;
}>;

export type EmptyTimelineLabels = Readonly<{
  conversation: string;
  emptyAfter: string;
  emptyBefore: string;
  selectProject: string;
  suggestions: string;
}>;

const suggestionIcons = {
  architecture: <Compass className="size-3.5" aria-hidden="true" />,
  brainstorm: <Lightbulb className="size-3.5" aria-hidden="true" />,
  debug: <Bug className="size-3.5" aria-hidden="true" />,
  explain: <BookOpen className="size-3.5" aria-hidden="true" />,
  plan: <CalendarDays className="size-3.5" aria-hidden="true" />,
  review: <GitPullRequestDraft className="size-3.5" aria-hidden="true" />,
  saved: <Bookmark className="size-3.5 text-brand" aria-hidden="true" />,
  test: <FlaskConical className="size-3.5" aria-hidden="true" />,
  write: <PencilLine className="size-3.5" aria-hidden="true" />,
} satisfies Record<string, ReactNode>;

const chatSuggestionKinds = ["write", "explain", "brainstorm", "plan"] as const;

/** 两端共用普通聊天的建议顺序与图标，按应用当前语言读取按钮和预填内容。 */
export function resolveChatSuggestions(
  translate: (key: string) => string,
): readonly EmptyTimelineSuggestion[] {
  return chatSuggestionKinds.map((kind) => ({
    id: kind,
    kind,
    label: translate(`timeline.emptySuggestions.temporary.${kind}Label`),
    prompt: translate(`timeline.emptySuggestions.temporary.${kind}Prompt`),
  }));
}

export type EmptyTimelineProps = Readonly<{
  labels: EmptyTimelineLabels;
  onProjectChange: (projectId: string) => void;
  onSelectSuggestion?: ((prompt: string) => void) | undefined;
  options: readonly EmptyTimelineProjectOption[];
  selectedOptionId: string;
  showProjectPrompts?: boolean;
  suggestions?: readonly EmptyTimelineSuggestion[];
}>;

type TimelineSuggestionsProps = Readonly<{
  label: string;
  onSelect: (prompt: string) => void;
  suggestions: readonly EmptyTimelineSuggestion[];
}>;

const projectSuggestionLimit = 4;

function ProjectTimelineSuggestions({
  projectId,
  suggestions,
  ...props
}: TimelineSuggestionsProps & { projectId: string }) {
  const savedPrompts = useSavedPrompts();
  const projectSuggestions: EmptyTimelineSuggestion[] = [];
  // 只取当前项目的提示词，沿用存储顺序。填满四个位置后立即结束扫描。
  for (const prompt of savedPrompts) {
    if (prompt.projectId !== projectId) continue;
    projectSuggestions.push({
      id: `saved-prompt:${prompt.id}`,
      kind: "saved",
      label: prompt.name,
      prompt: prompt.content,
    });
    if (projectSuggestions.length === projectSuggestionLimit) break;
  }
  projectSuggestions.push(
    ...suggestions.slice(0, projectSuggestionLimit - projectSuggestions.length),
  );
  return <TimelineSuggestions {...props} compact suggestions={projectSuggestions} />;
}

function TimelineSuggestions({
  compact = false,
  label,
  onSelect,
  suggestions,
}: TimelineSuggestionsProps & { compact?: boolean }) {
  return (
    <Suggestions
      // 按会话栏的可用宽度切换两列和单排，桌面分栏时也能完整显示默认建议。
      className={
        compact
          ? "agent-welcome-suggestions mt-4 grid w-full max-w-sm grid-cols-2 items-stretch @min-[36rem]:w-fit @min-[36rem]:max-w-full @min-[36rem]:grid-cols-[repeat(4,minmax(0,max-content))]"
          : "agent-welcome-suggestions mt-6 max-w-xl"
      }
      label={label}
    >
      {suggestions.map((item) => (
        <TooltipLabel key={item.id} tip={item.kind === "saved" ? item.label : undefined}>
          <Suggestion
            className={compact && item.kind === "saved" ? "@min-[36rem]:max-w-36" : undefined}
            compact={compact}
            icon={item.kind === undefined ? undefined : suggestionIcons[item.kind]}
            label={item.label}
            onClick={onSelect}
            suggestion={item.prompt}
            wrapLabel={compact && item.kind !== "saved"}
          />
        </TooltipLabel>
      ))}
    </Suggestions>
  );
}

/** Web、移动端与桌面端共用项目范围切换与新建会话建议。 */
export function EmptyTimeline({
  labels,
  onProjectChange,
  onSelectSuggestion,
  options,
  selectedOptionId,
  showProjectPrompts = false,
  suggestions = [],
}: EmptyTimelineProps) {
  const selectedName = options.find((option) => option.id === selectedOptionId)?.name ?? "";
  const suggestionProps =
    onSelectSuggestion === undefined
      ? undefined
      : { label: labels.suggestions, onSelect: onSelectSuggestion, suggestions };

  return (
    <section
      aria-label={labels.conversation}
      className="grid min-h-0 min-w-0 flex-1 grid-cols-1 place-items-center px-4 py-6 sm:px-6"
    >
      <div className="@container flex w-full max-w-2xl flex-col items-center text-center">
        <div
          className="agent-welcome-emblem grid size-12 place-items-center rounded-surface border border-separator bg-raised text-muted-foreground shadow-sm"
          data-slot="empty-timeline-emblem"
        >
          <MessageSquareCode aria-hidden="true" className="size-6" strokeWidth={1.6} />
        </div>
        <h2 className="agent-welcome-title mt-5 flex flex-wrap items-center justify-center gap-y-1 text-balance text-xl font-medium leading-tight text-foreground">
          <span>{labels.emptyBefore}</span>
          <span className="group relative mx-1 inline-flex max-w-full items-center gap-0.5 rounded-control px-1.5 py-0.5 transition-colors hover:bg-control-hover focus-within:bg-control-hover focus-within:shadow-focus">
            {/* 三段标题由父级居中对齐；透明原生选择器覆盖名称，保留完整键盘与无障碍交互。 */}
            <span
              aria-hidden="true"
              className="block max-w-full truncate whitespace-pre font-sans font-medium text-foreground underline decoration-separator-strong underline-offset-4 transition-colors group-hover:decoration-foreground"
            >
              {selectedName}
            </span>
            <ChevronDown
              aria-hidden="true"
              className="size-3.5 shrink-0 text-subtle-foreground transition-colors group-hover:text-foreground"
            />
            <select
              aria-label={labels.selectProject}
              className="absolute inset-0 size-full min-w-0 cursor-pointer appearance-none opacity-0 outline-none"
              onChange={(event) => {
                const nextId = event.currentTarget.value;
                if (nextId !== selectedOptionId) {
                  onProjectChange(nextId);
                }
              }}
              value={selectedOptionId}
            >
              {options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </span>
          <span>{labels.emptyAfter}</span>
        </h2>
        {suggestionProps &&
          (showProjectPrompts ? (
            <ProjectTimelineSuggestions {...suggestionProps} projectId={selectedOptionId} />
          ) : suggestions.length > 0 ? (
            <TimelineSuggestions {...suggestionProps} />
          ) : null)}
      </div>
    </section>
  );
}
