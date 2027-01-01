import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type {
  AppInfoResponse,
  NativeAppInfoResponse,
  AppUpdateInstallProgress,
} from "@codexly/protocol";
import type { CodexlyAppUpdateClient } from "./project-query-contracts.js";

export type ApplicationInfo = AppInfoResponse | NativeAppInfoResponse;
export type NativeUpdater = Readonly<{
  getAppInfo: (
    ...args: Parameters<CodexlyAppUpdateClient["getAppInfo"]>
  ) => Promise<NativeAppInfoResponse>;
  install: (
    version: string,
    options: { onProgress?: (progress: AppUpdateInstallProgress) => void },
  ) => Promise<void>;
  subscribe: (onChanged: () => void) => Promise<() => void>;
}>;
type InfoClient = Pick<NativeUpdater | CodexlyAppUpdateClient, "getAppInfo">;
export const appInfoQueryKey = ["app-info"] as const;
export function appInfoQueryOptions(client: InfoClient) {
  return queryOptions({
    queryFn: ({ signal }): Promise<ApplicationInfo> => client.getAppInfo({ signal }),
    queryKey: appInfoQueryKey,
    staleTime: 5 * 60_000,
  });
}

export function refreshAppInfo(queryClient: QueryClient, client: InfoClient) {
  // fetchQuery 合并在途检查并同步查询状态；显式刷新同时绕过浏览器和服务端缓存。
  return queryClient
    .fetchQuery({
      ...appInfoQueryOptions(client),
      queryFn: ({ signal }) => client.getAppInfo({ refresh: true, signal }),
      staleTime: 0,
    })
    .catch(() => undefined); // 错误保留在查询状态中，由关于页展示并允许重试。
}

export function appUpdateProgressQueryOptions(client: CodexlyAppUpdateClient, enabled = false) {
  return queryOptions({
    enabled,
    queryFn: ({ signal }) => client.getAppUpdateProgress({ signal }),
    queryKey: ["app-update", "progress"] as const,
    refetchInterval: enabled ? 250 : false,
  });
}

// 原生更新按字节报告进度。未知总量时保持不定进度。
export function calculateUpdatePercentage(
  progress: AppUpdateInstallProgress | null,
): number | null {
  if (
    progress?.totalBytes === null ||
    progress?.totalBytes === undefined ||
    progress.totalBytes <= 0
  ) {
    return null;
  }
  return Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100));
}
