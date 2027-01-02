import { QueryClient } from "@tanstack/react-query";
import { installInactiveSnapshotMemoryLimit } from "@codexly/frontend-core/snapshot-memory";
import { createActionMutationCache } from "./action-notifications.js";

// 每个服务独立维护查询与写入状态，沿用宿主原始项目、任务 ID 和失效规则。
export function createWorkspaceQueryClient() {
  const queryClient = new QueryClient({
    mutationCache: createActionMutationCache(),
    defaultOptions: {
      queries: {
        gcTime: 2 * 60_000,
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: 30_000,
      },
    },
  });
  installInactiveSnapshotMemoryLimit(queryClient);
  return queryClient;
}
