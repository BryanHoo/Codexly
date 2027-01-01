import { listen } from "@tauri-apps/api/event";
import type { NativeUpdater } from "@codexly/workbench/app-update-query-options";
import { getDesktopAppInfo, installDesktopUpdate } from "./application-commands.js";

export const nativeUpdater: NativeUpdater = {
  getAppInfo: getDesktopAppInfo,
  install: installDesktopUpdate,
  subscribe: (onChanged) => listen("app-update://changed", onChanged),
};
