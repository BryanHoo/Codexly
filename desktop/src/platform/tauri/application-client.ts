import { CodexlyClient, type ReadOptions } from "@codexly/client";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import { Channel } from "@tauri-apps/api/core";
import type {
  AppInfoResponse,
  AppUpdateInstallProgress,
  AutomaticUpdate,
  ExportDiagnosticsResponse,
} from "@/protocol/index.js";
import type { DownloadWorkbenchBackgroundResponse } from "@/protocol/workbench-background.js";
import { daemonTransport } from "./daemon-transport.js";
import { invoke } from "./native-invoke.js";

/** 业务调用直接使用共享 SDK，桌面只注入传输、受限资源地址和系统交互。 */
export class TauriApplicationClient extends CodexlyClient {
  public constructor() {
    super(daemonTransport);
    this.setProjectCapacityListener(notifyAcpProjectCapacity);
  }

  public exportDiagnostics() {
    return invoke<ExportDiagnosticsResponse>("export_diagnostics");
  }

  public getDesktopAppInfo(options: ReadOptions & { refresh?: boolean } = {}) {
    options.signal?.throwIfAborted();
    return invoke<AppInfoResponse>("get_app_info", options.refresh ? { refresh: true } : undefined);
  }

  public setAutomaticAppUpdate(mode: AutomaticUpdate) {
    return invoke<void>("set_automatic_app_update", { mode });
  }

  public installDesktopUpdate(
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

  public downloadWorkbenchBackground(day: string) {
    return invoke<DownloadWorkbenchBackgroundResponse>("download_workbench_background", { day });
  }
}
