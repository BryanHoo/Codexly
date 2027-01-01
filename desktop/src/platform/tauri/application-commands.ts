import type { ReadOptions } from "@codexly/client";
import { Channel } from "@tauri-apps/api/core";
import type {
  AppInfoResponse,
  AppUpdateInstallProgress,
  AutomaticUpdate,
} from "@/protocol/index.js";
import type { DownloadWorkbenchBackgroundResponse } from "@/protocol/workbench-background.js";
import { invoke } from "./native-invoke.js";

export function getDesktopAppInfo(options: ReadOptions & { refresh?: boolean } = {}) {
  options.signal?.throwIfAborted();
  return invoke<AppInfoResponse>("get_app_info", options.refresh ? { refresh: true } : undefined);
}

export function setAutomaticAppUpdate(mode: AutomaticUpdate) {
  return invoke<void>("set_automatic_app_update", { mode });
}

export function installDesktopUpdate(
  version: string,
  options: { onProgress?: (progress: AppUpdateInstallProgress) => void } = {},
) {
  let latestSequence = 0;
  const onProgress = new Channel<AppUpdateInstallProgress>((progress) => {
    if (progress.sequence <= latestSequence) return;
    latestSequence = progress.sequence;
    options.onProgress?.(progress);
  });
  return invoke<void>("install_app_update", { onProgress, version });
}

export function downloadWorkbenchBackground(day: string) {
  return invoke<DownloadWorkbenchBackgroundResponse>("download_workbench_background", { day });
}
