import { projectRouteId } from "@codexly/frontend-core/split-task-navigation";
import type { ServerConnection } from "@codexly/protocol";
import { createContext, useContext } from "react";

// 仅跨工作台边界的身份需要连接前缀。组件内部的项目 ID 保持原值，避免污染 API 参数。
export const ServerScopeContext = createContext<ServerConnection | undefined>(undefined);
export function useServerScope() {
  return useContext(ServerScopeContext);
}
export function useProjectRouteId(projectId: string) {
  return projectRouteId(projectId, useServerScope()?.id);
}
