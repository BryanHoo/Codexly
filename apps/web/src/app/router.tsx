import { createWorkbenchRouter } from "@codexly/workbench/views/workbench-router";
import { browserWallpapers } from "../features/settings/browser-wallpapers.js";

export const router = createWorkbenchRouter(
  browserWallpapers,
  () => import("../features/workbench/components/workbench-shell.js"),
);
