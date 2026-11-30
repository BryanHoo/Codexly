import { AsyncQuestionnaireCard } from "@codexly/ui/core/async-questionnaire-card";
import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../shared/components/core/tooltip.js";
import type { TaskStore } from "../../conversation/runtime/task-store-core.js";
import { createAsyncQuestionProjection, type QuestionEntry } from "./async-question-projection.js";
import { resolveQuestionActivity, useAsyncQuestionSession } from "./async-question-session.js";

// 无待回答问题时不加载表单代码，降低工作台初始加载量。
const AsyncQuestions = lazy(() => import("./async-questions.js").then((module) => ({ default: module.AsyncQuestions })));

export function AsyncQuestionDock({ taskStore }: Readonly<{ taskStore: TaskStore | undefined }>) {
  const session = useAsyncQuestionSession();
  const projection = useMemo(() => createAsyncQuestionProjection(taskStore), [taskStore]);
  const entries = useSyncExternalStore(projection.subscribe, projection.getSnapshot);
  return session === null ? null : <QuestionDockContent entries={entries} session={session} />;
}

function QuestionDockContent({ entries, session }: Readonly<{
  entries: readonly QuestionEntry[];
  session: NonNullable<ReturnType<typeof useAsyncQuestionSession>>;
}>) {
  const { t } = useTranslation("conversation");
  const pending = useStore(session.store, useShallow((state) =>
    entries.filter((entry) => !isResolved(entry, state))));
  const resolved = useStore(session.store, useShallow((state) =>
    entries.filter((entry) => isResolved(entry, state)).map((entry) => entry.item.id)));
  // 历史恢复完成后批量校准原生状态，已关闭或已回答的问题不能因重启重新变成待处理。
  useEffect(() => resolveQuestionActivity(session.scope, resolved), [session.scope, resolved]);
  const [selectedKey, setSelectedKey] = useState<string>();
  const selectedIndex = Math.max(0, pending.findIndex((entry) => entry.key === selectedKey));
  const selected = pending[selectedIndex];
  if (selected === undefined) return null;

  return (
    <div className="shrink-0 min-w-0 bg-content px-1 pb-2 sm:px-5">
    <AsyncQuestionnaireCard
      className="mx-auto max-w-content"
      title={t("asyncQuestions.pendingCount", { count: pending.length })}
      label={t("asyncQuestions.pending")}
      collapse={t("asyncQuestions.collapse")}
      expand={t("asyncQuestions.expand")}
      close={{
          label: t("asyncQuestions.dismiss"),
          onClick: () => session.store.getState().dismiss(selected.key, selected.item.id),
      }}
      showTooltips
      headerActions={pending.length < 2 ? null : (
          <>
            <DockButton icon={ChevronLeft} label={t("asyncQuestions.previous")} disabled={selectedIndex === 0}
              onClick={() => setSelectedKey(pending[selectedIndex - 1]!.key)} />
            <span className="min-w-8 text-center text-caption tabular-nums">{selectedIndex + 1}/{pending.length}</span>
            <DockButton icon={ChevronRight} label={t("asyncQuestions.next")} disabled={selectedIndex === pending.length - 1}
              onClick={() => setSelectedKey(pending[selectedIndex + 1]!.key)} />
          </>
        )}
    >
        <Suspense fallback={null}>
          <AsyncQuestions key={selected.key} questionId={selected.key} item={selected.item} />
        </Suspense>
    </AsyncQuestionnaireCard>
    </div>
  );
}

function DockButton({ label, disabled, onClick, icon: Icon }: Readonly<{
  label: string;
  disabled?: boolean;
  onClick: () => void;
  icon: LucideIcon;
}>) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon-toolbar" aria-label={label} disabled={disabled} onClick={onClick}>
        <Icon className="size-3.5" />
      </Button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}

/** 兼容旧版按原生 ID 保存的关闭记录，新记录统一按稳定问题身份保存。 */
function isResolved(entry: QuestionEntry, state: { sentIds: ReadonlySet<string>; dismissedIds: ReadonlySet<string> }): boolean {
  return [entry.key, entry.item.id, ...(entry.item.identityAliases ?? [])].some((id) =>
    state.sentIds.has(id) || state.dismissedIds.has(id));
}
