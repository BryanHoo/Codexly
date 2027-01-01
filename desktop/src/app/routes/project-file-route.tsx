import { createRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { parseProjectFilePopupSearch } from "@codexly/ui/core/project-file-popup";
import { rootRoute } from "./root-route.js";

export const projectFileRoute = createRoute({
  component: ProjectFileRoute,
  getParentRoute: () => rootRoute,
  path: "p/$projectId/file",
  validateSearch: parseProjectFilePopupSearch,
});

function loadProjectFilePopupPage() {
  return import("@codexly/workbench/views/project-file-popup-page");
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
