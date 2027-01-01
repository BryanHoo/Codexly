import type { AppUpdateInstallProgress } from "@/protocol/index.js";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { mutationOptions, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";

import { getDesktopAppInfo, installDesktopUpdate } from "../../platform/tauri/application-commands.js";

export const appInfoQueryKey = ["app-info"] as const;

export function appInfoQueryOptions() {
  return queryOptions({
    queryFn: ({ signal }) => getDesktopAppInfo({ signal }),
    queryKey: appInfoQueryKey,
    staleTime: 5 * 60_000,
  });
}

export function useDesktopAppInfo() {
  const queryClient = useQueryClient();
  const options = appInfoQueryOptions();
  const result = useQuery(options);
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const queryKey = appInfoQueryKey;
    void listen("app-update://changed", () => {
      if (!cancelled) void queryClient.invalidateQueries({ queryKey });
    })
      .then((cleanup) => {
        if (cancelled) cleanup();
        else {
          unlisten = cleanup;
          // 同步注册前可能完成的后台检查，后续仅由原生事件刷新。
          void queryClient.invalidateQueries({ queryKey });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [queryClient]);
  return {
    data: result.data,
    error: result.error,
    isPending: result.isPending,
    checkForUpdates: async () => {
      await getDesktopAppInfo({ refresh: true });
      await queryClient.invalidateQueries({ queryKey: appInfoQueryKey });
    },
  };
}

export function appUpdateMutationOptions() {
  return mutationOptions({
    meta: { actionNotification: false },
    mutationFn: ({
      onProgress,
      version,
    }: Readonly<{
      onProgress: (progress: AppUpdateInstallProgress) => void;
      version: string;
    }>) => installDesktopUpdate(version, { onProgress }),
    mutationKey: ["app-update", "install"] as const,
    scope: { id: "app-update" },
  });
}

// 原生更新按字节报告进度。未知总量时保持不定进度。
export function calculateUpdatePercentage(progress: AppUpdateInstallProgress | null): number | null {
  if (
    progress?.totalBytes === null ||
    progress?.totalBytes === undefined ||
    progress.totalBytes <= 0
  ) {
    return null;
  }
  return Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100));
}
