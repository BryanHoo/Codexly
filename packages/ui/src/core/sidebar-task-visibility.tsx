import type { AgentEngine } from "@codexly/protocol";
import { useMemo } from "react";
import { useSelectedEngines } from "./engine-selection.js";

export function useSidebarTaskEngines(): ReadonlySet<AgentEngine> {
  const engines = useSelectedEngines();
  // 左栏只按设置里的启用列表筛选任务，登录或连接状态变化时仍可浏览历史。
  return useMemo(() => new Set(engines), [engines]);
}
