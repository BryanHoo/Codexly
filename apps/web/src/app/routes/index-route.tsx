import { createRoute } from "@tanstack/react-router";
import { WorkbenchIndex } from "@codexly/workbench/views/workbench-index";
import { rootRoute } from "./root-route.js";

export const indexRoute = createRoute({
  component: WorkbenchIndex,
  getParentRoute: () => rootRoute,
  path: "/",
});
