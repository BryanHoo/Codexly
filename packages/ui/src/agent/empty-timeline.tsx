import {
  BookOpen,
  Bug,
  ChevronDown,
  Compass,
  FlaskConical,
  GitPullRequestDraft,
  ListChecks,
  MessageSquareCode,
  Sparkles,
} from "lucide-react";
import type { ReactNode } from "react";
import { Suggestion, Suggestions } from "./suggestion.js";

export type EmptyTimelineProjectOption = Readonly<{
  id: string;
  name: string;
}>;

export type EmptyTimelineSuggestionKind =
  "architecture" | "debug" | "explain" | "plan" | "refactor" | "review" | "test";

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

const suggestionIcons: Record<EmptyTimelineSuggestionKind, ReactNode> = {
  architecture: <Compass className="size-3.5" aria-hidden="true" />,
  debug: <Bug className="size-3.5" aria-hidden="true" />,
  explain: <BookOpen className="size-3.5" aria-hidden="true" />,
  plan: <ListChecks className="size-3.5" aria-hidden="true" />,
  refactor: <Sparkles className="size-3.5" aria-hidden="true" />,
  review: <GitPullRequestDraft className="size-3.5" aria-hidden="true" />,
  test: <FlaskConical className="size-3.5" aria-hidden="true" />,
};

export type EmptyTimelineProps = Readonly<{
  labels: EmptyTimelineLabels;
  onProjectChange: (projectId: string) => void;
  onSelectSuggestion?: ((prompt: string) => void) | undefined;
  options: readonly EmptyTimelineProjectOption[];
  selectedOptionId: string;
  suggestions?: readonly EmptyTimelineSuggestion[];
}>;

/** Web、移动端与桌面端共用的新建任务空态：项目范围切换与 AI Elements 快捷建议芯片。 */
export function EmptyTimeline({
  labels,
  onProjectChange,
  onSelectSuggestion,
  options,
  selectedOptionId,
  suggestions = [],
}: EmptyTimelineProps) {
  const selectedName = options.find((option) => option.id === selectedOptionId)?.name ?? "";
  const showSuggestions = onSelectSuggestion !== undefined && suggestions.length > 0;

  return (
    <section
      aria-label={labels.conversation}
      className="grid min-h-0 flex-1 place-items-center px-4 py-6 sm:px-6"
    >
      <div className="flex w-full max-w-2xl flex-col items-center text-center">
        <div
          className="grid size-12 place-items-center rounded-surface border border-separator bg-raised text-muted-foreground shadow-sm"
          data-slot="empty-timeline-emblem"
        >
          <MessageSquareCode aria-hidden="true" className="size-6" strokeWidth={1.6} />
        </div>
        <h2 className="mt-5 flex flex-wrap items-center justify-center gap-y-1 text-balance text-xl font-medium leading-tight text-foreground">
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
        {showSuggestions ? (
          <Suggestions className="mt-6 max-w-xl" label={labels.suggestions}>
            {suggestions.map((item) => (
              <Suggestion
                icon={item.kind === undefined ? undefined : suggestionIcons[item.kind]}
                key={item.id}
                label={item.label}
                onClick={onSelectSuggestion}
                suggestion={item.prompt}
              />
            ))}
          </Suggestions>
        ) : null}
      </div>
    </section>
  );
}
