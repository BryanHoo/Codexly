import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { Button } from "@codexly/ui/core/button";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { NotFound as SharedNotFound } from "@codexly/ui/core/not-found";
import { useProductName } from "@codexly/ui/core/product-brand";
import { parseProjectFilePopupSearch } from "@codexly/ui/core/project-file-popup";
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  useMatch,
  useRouterState,
} from "@tanstack/react-router";
import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { useTranslation } from "../i18n.js";
import { productNamePreference } from "../product-name-preference.js";
import type { WorkbenchShellProps } from "../workbench-shell-contracts.js";
import type { WallpaperStorage } from "../workbench-background-preference.js";
import { WorkbenchBackground } from "./workbench-background.js";
import { WorkbenchIndex } from "./workbench-index.js";

interface WorkbenchRouterContext {
  storage: WallpaperStorage;
  Shell: ComponentType<WorkbenchShellProps>;
}

const rootRoute = createRootRouteWithContext<WorkbenchRouterContext>()({
  component: RootLayout,
  errorComponent: RouteError,
  notFoundComponent: NotFound,
});

function RouteError({ error, reset }: Readonly<{ error: Error; reset: () => void }>) {
  const { t } = useTranslation("common");
  return (
    <main
      className="grid h-full place-items-center bg-window px-6"
      aria-labelledby="route-error-title"
    >
      <section className="w-full max-w-lg rounded-surface bg-raised p-6 shadow-panel">
        <p className="mb-2 text-xs font-semibold text-danger uppercase">
          {t("errors.routeErrorLabel")}
        </p>
        <h1 id="route-error-title" className="text-xl font-semibold text-foreground">
          {t("errors.routeErrorTitle")}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">{error.message}</p>
        <Button
          variant="ghost"
          className="mt-5 bg-control font-medium text-foreground shadow-sm"
          onClick={reset}
          type="button"
        >
          {t("actions.retry")}
        </Button>
      </section>
    </main>
  );
}

function RootLayout() {
  return (
    <div className="h-full min-h-0 bg-window text-foreground" data-testid="app-root">
      <ProductDocumentTitle />
      <Outlet />
    </div>
  );
}

function ProductDocumentTitle() {
  const name = useProductName(productNamePreference);
  const isFilePopup = useMatch({
    from: "/p/$projectId/file",
    shouldThrow: false,
    select: () => true,
  });
  useEffect(() => {
    // 独立文件窗口沿用文件标题，返回工作台时恢复已保存的产品名。
    if (!isFilePopup) document.title = name;
  }, [isFilePopup, name]);
  return null;
}

function NotFound() {
  const { t } = useTranslation("common");
  return (
    <SharedNotFound
      backLabel={t("actions.backToWorkbench")}
      description={t("errors.notFoundDescription")}
      renderBackLink={(props) => <Link {...props} to="/" />}
      title={t("errors.notFoundTitle")}
    />
  );
}

const indexRoute = createRoute({
  component: WorkbenchIndex,
  getParentRoute: () => rootRoute,
  path: "/",
});

const projectFileRoute = createRoute({
  component: ProjectFileRoute,
  getParentRoute: () => rootRoute,
  path: "p/$projectId/file",
  validateSearch: parseProjectFilePopupSearch,
});

function loadProjectFilePopupPage() {
  return import("./project-file-popup-page.js");
}

const DeferredProjectFilePopupPage = lazy(() =>
  loadProjectFilePopupPage().then((module) => ({ default: module.ProjectFilePopupPage })),
);

function ProjectFileRoute() {
  const { projectId } = projectFileRoute.useParams();
  const search = projectFileRoute.useSearch();
  return (
    <Suspense fallback={null}>
      <DeferredProjectFilePopupPage projectId={projectId} search={search} />
    </Suspense>
  );
}

const workbenchLayoutRoute = createRoute({
  component: WorkbenchLayout,
  getParentRoute: () => rootRoute,
  id: "workbench",
});

function page<Path extends string>(path: Path) {
  return createRoute({ getParentRoute: () => workbenchLayoutRoute, path });
}
const projectBoard = page("p/$projectId/board");
const temporaryBoard = page("temporary/board");
const projectSchedule = page("p/$projectId/scheduled");
const temporarySchedule = page("temporary/scheduled");

function WorkbenchLayout() {
  const { storage, Shell } = workbenchLayoutRoute.useRouteContext();
  const { t } = useTranslation("common");
  const route = useRouterState({
    select: (state) => {
      const match = state.matches.at(-1);
      const params = match?.params;
      // 项目、任务或待办的 ID 也可能叫 board 或 scheduled，只有实际匹配的路由才能决定视图。
      return {
        board: match?.routeId === projectBoard.id || match?.routeId === temporaryBoard.id,
        scheduled: match?.routeId === projectSchedule.id || match?.routeId === temporarySchedule.id,
        projectId: params && "projectId" in params ? params.projectId : undefined,
        taskId: params && "taskId" in params ? params.taskId : undefined,
        todoId: params && "todoId" in params ? params.todoId : undefined,
      };
    },
    structuralSharing: true,
  });
  // 工作台与背景只挂载在共同父路由上，切换任务时保留侧栏、面板及分屏。
  return (
    <WorkbenchBackground storage={storage}>
      <Suspense fallback={<LoadingSkeleton variant="workspace" label={t("app.loadingProjects")} />}>
        <Shell
          board={route.board}
          scheduled={route.scheduled}
          projectId={route.projectId ?? TEMPORARY_TASK_SCOPE_ID}
          temporary={route.projectId === undefined}
          {...(route.taskId === undefined ? {} : { taskId: route.taskId })}
          {...(route.todoId === undefined ? {} : { todoId: route.todoId })}
        />
      </Suspense>
    </WorkbenchBackground>
  );
}

const routeTree = rootRoute.addChildren([
  indexRoute,
  projectFileRoute,
  workbenchLayoutRoute.addChildren([
    page("p/$projectId"),
    projectBoard,
    projectSchedule,
    page("p/$projectId/todo/$todoId"),
    page("p/$projectId/t/$taskId"),
    page("temporary"),
    temporaryBoard,
    temporarySchedule,
    page("temporary/t/$taskId"),
  ]),
]);

export function createWorkbenchRouter(
  storage: WallpaperStorage,
  loadShell: () => Promise<{ WorkbenchShell: ComponentType<WorkbenchShellProps> }>,
) {
  return createRouter({
    context: {
      storage,
      Shell: lazy(() => loadShell().then(({ WorkbenchShell }) => ({ default: WorkbenchShell }))),
    },
    defaultPreload: "intent",
    routeTree,
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createWorkbenchRouter>;
  }
}
