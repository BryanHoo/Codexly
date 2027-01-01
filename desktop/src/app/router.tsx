import {createWorkbenchRouter} from "@codexly/workbench/views/workbench-router";
import { nativeWallpapers } from "../platform/tauri/wallpapers.js";

export const router = createWorkbenchRouter(nativeWallpapers, () =>
  import("../features/workbench/components/workbench-shell.js"),
);
