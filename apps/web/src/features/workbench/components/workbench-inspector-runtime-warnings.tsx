import { AlertTriangle, ChevronRight } from "lucide-react";
import { useStore } from "zustand";

import { i18n } from "../../../i18n/i18n.js";
import type { TaskStore } from "../../conversation/runtime/task-store.js";
import { InspectorSection } from "./workbench-inspector-sections.js";

export function RuntimeWarningsSection({ store }: Readonly<{ store: TaskStore }>) {
  const warnings = useStore(store, (state) => state.notices).filter(
    (notice) => notice.payload.code === "runtime_warning",
  );
  if (warnings.length === 0) return null;

  return (
    <InspectorSection
      action={<span className="inspector-count-pill">{warnings.length}</span>}
      icon={<AlertTriangle className="size-3.5 text-warning" />}
      title={i18n.t("inspector.runtimeWarnings", { ns: "conversation" })}
    >
      <div className="space-y-1">
        {warnings.map((warning) => (
          <details
            className="inspector-warning-item group rounded-control px-2 py-1.5"
            data-runtime-warning=""
            key={`${warning.sessionId}:${String(warning.sequence)}`}
          >
            <summary className="flex min-h-7 cursor-pointer list-none items-center gap-2 text-label text-foreground focus-visible:shadow-focus focus-visible:outline-none [&::-webkit-details-marker]:hidden">
              <ChevronRight
                aria-hidden="true"
                className="inspector-tree-chevron size-3.5 shrink-0 text-muted-foreground group-open:rotate-90"
              />
              <span className="min-w-0 flex-1 truncate">
                {warning.payload.message.split(/\r?\n/u)[0]}
              </span>
            </summary>
            <p className="mt-1 break-words whitespace-pre-wrap border-l border-separator pl-3 ml-2 text-caption leading-5 text-muted-foreground">
              {warning.payload.message}
            </p>
          </details>
        ))}
      </div>
    </InspectorSection>
  );
}
