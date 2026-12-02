import type { TaskNotice, TaskStore } from "../../conversation/runtime/task-store.js";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { useStore } from "zustand";

import { i18n } from "../../../i18n/i18n.js";
import { WorkbenchInspectorIncrementalList } from "@codexly/ui/core/workbench-inspector-incremental-list";
import { InspectorSection } from "./workbench-inspector-sections.js";

function WarningNoticeRow({ notice }: Readonly<{ notice: TaskNotice }>) {
  const title = i18n.t(`timeline.notice.${notice.payload.code}`, { ns: "conversation" });
  return (
    <details className="inspector-warning-item group rounded-control px-2 py-0.5">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 text-label text-foreground focus-visible:shadow-focus focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 flex-1 truncate">{title}: {notice.payload.message}</span>
        <ChevronRight aria-hidden="true" className="inspector-tree-chevron size-3.5 shrink-0 text-muted-foreground group-open:rotate-90" />
      </summary>
      <p className="ml-2 whitespace-pre-wrap break-words border-l border-separator pl-3 pb-2 text-caption leading-5 text-muted-foreground">
        {notice.payload.message}
      </p>
    </details>
  );
}

export function WarningNoticesSection({ notices }: Readonly<{ notices: readonly TaskNotice[] }>) {
  const warnings = notices.filter((notice) => notice.payload.level === "warning");
  if (warnings.length === 0) return null;

  return (
    <InspectorSection
      action={<span className="inspector-count-pill">{warnings.length}</span>}
      icon={<AlertTriangle className="size-3.5 text-warning" />}
      title={i18n.t("inspector.warnings", { ns: "conversation" })}
    >
      <WorkbenchInspectorIncrementalList
        ariaLabel={i18n.t("inspector.warnings", { ns: "conversation" })}
        showMoreLabel={i18n.t("inspector.showMore", { ns: "conversation" })}
        getKey={(notice) => `${notice.sessionId}:${String(notice.sequence)}`}
        items={warnings}
        renderItem={(notice) => <WarningNoticeRow notice={notice} />}
      />
    </InspectorSection>
  );
}

export function StoreWarningNoticesSection({ store }: Readonly<{ store: TaskStore }>) {
  const notices = useStore(store, (state) => state.notices);
  return <WarningNoticesSection notices={notices} />;
}
