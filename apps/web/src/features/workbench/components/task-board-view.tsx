import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { lazy, Suspense } from "react";
import { useTranslation } from "../../../i18n/i18n.js";

const TaskBoardContainer = lazy(() =>
  import("./task-board-container.js").then((module) => ({ default: module.TaskBoardContainer })),
);

export function TaskBoardView({ projectId }: Readonly<{ projectId: string }>) {
  const { t } = useTranslation("workbench");
  return (
    <Suspense
      fallback={
        <LoadingSkeleton variant="cards" className="flex-1 p-6" label={t("taskBoard.label")} />
      }
    >
      <TaskBoardContainer projectId={projectId} />
    </Suspense>
  );
}
