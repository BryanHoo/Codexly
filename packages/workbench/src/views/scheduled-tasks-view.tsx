import type { WorkbenchHost } from "../workbench-host.js";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

const LazyScheduledTasksContainer = lazy(() =>
  import("./scheduled-tasks-container.js").then((module) => ({
    default: module.ScheduledTasksContainer,
  })),
);

export function ScheduledTasksView(
  props: Readonly<{
    context: ReturnType<typeof useWorkbenchShellController>;
    projectId: string;
    Composer: WorkbenchHost["Composer"];
  }>,
) {
  const { t } = useTranslation("workbench");
  return (
    <Suspense
      fallback={
        <LoadingSkeleton
          variant="cards"
          className="flex-1 p-6"
          label={t("scheduledTasks.loading")}
        />
      }
    >
      <LazyScheduledTasksContainer {...props} />
    </Suspense>
  );
}
