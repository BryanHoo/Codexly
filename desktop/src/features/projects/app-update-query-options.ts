import type { AppUpdateInstallProgress } from "@/protocol/index.js";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { mutationOptions, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";

import { nativeClient, type NativeAppUpdateClient } from "./project-query-contracts.js";

export const appInfoQueryKey = ["app-info"] as const;

export function appInfoQueryOptions(client: NativeAppUpdateClient = nativeClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.getDesktopAppInfo({ signal }),
    queryKey: appInfoQueryKey,
    staleTime: 5 * 60_000,
  });
}

export function useDesktopAppInfo(client: NativeAppUpdateClient) {
  const queryClient = useQueryClient();
  const options = appInfoQueryOptions(client);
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
      await client.getDesktopAppInfo({ refresh: true });
      await queryClient.invalidateQueries({ queryKey: appInfoQueryKey });
    },
  };
}

export function appUpdateMutationOptions(client: NativeAppUpdateClient = nativeClient) {
  return mutationOptions({
    meta: { actionNotification: false },
    mutationFn: ({
      onProgress,
      version,
    }: Readonly<{
      onProgress: (progress: AppUpdateInstallProgress) => void;
      version: string;
    }>) => client.installDesktopUpdate(version, { onProgress }),
    mutationKey: ["app-update", "install"] as const,
    scope: { id: "app-update" },
  });
}
