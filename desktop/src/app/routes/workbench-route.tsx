import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { TEMPORARY_TASK_SCOPE_ID } from "@/protocol/index.js";
import { createRoute, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { useTranslation } from "@codexly/workbench/i18n";
import type { WorkbenchShellProps } from "@codexly/workbench/workbench-shell-contracts";
import { nativeWallpapers } from "../../platform/tauri/wallpapers.js";
import { WorkbenchBackground } from "@codexly/workbench/views/workbench-background";
import { rootRoute } from "./root-route.js";

export const workbenchLayoutRoute = createRoute({
  component: WorkbenchLayout,
  getParentRoute: () => rootRoute,
  id: "workbench",
});

function WorkbenchLayout() {
  const routeParams = useRouterState({
    select: (state) => {
      const params = state.matches.at(-1)?.params;
      return {
        board: state.location.pathname.endsWith("/board"),
        scheduled: state.location.pathname.endsWith("/scheduled"),
        todoId: params !== undefined && "todoId" in params ? params.todoId : undefined,
        projectId: params !== undefined && "projectId" in params ? params.projectId : undefined,
        taskId: params !== undefined && "taskId" in params ? params.taskId : undefined,
      };
    },
  });
  const projectId = routeParams.projectId ?? TEMPORARY_TASK_SCOPE_ID;
  const temporary = routeParams.projectId === undefined;

  // Shell 与背景都归属共同父路由，切换 Task 或新建任务时保留侧栏和面板布局。
  return (
    <WorkbenchBackground storage={nativeWallpapers}>
      <WorkbenchRoute
        board={routeParams.board}
        scheduled={routeParams.scheduled}
        {...(routeParams.todoId === undefined ? {} : { todoId: routeParams.todoId })}
        projectId={projectId}
        temporary={temporary}
        {...(routeParams.taskId === undefined ? {} : { taskId: routeParams.taskId })}
      />
    </WorkbenchBackground>
  );
}

export function loadWorkbenchShell() {
  return import("../../features/workbench/components/workbench-shell.js");
}

const DeferredWorkbenchShell = lazy(() =>
  loadWorkbenchShell().then((module) => ({ default: module.WorkbenchShell })),
);

export function WorkbenchRoute(props: WorkbenchShellProps) {
  const { t } = useTranslation("common");
  return (
    <Suspense
      fallback={
        <LoadingSkeleton variant="workspace" label={t("app.loadingProjects")} />
      }
    >
      <DeferredWorkbenchShell {...props} />
    </Suspense>
  );
}
