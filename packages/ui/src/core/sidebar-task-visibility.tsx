import type { AgentEngine } from "@codexly/protocol";
import { useMemo, useState } from "react";
import { useSelectedEngines } from "./engine-selection.js";

export function useSidebarTaskEngines() {
  const engines = useSelectedEngines();
  const [selectedEngine, setSelectedEngine] = useState<AgentEngine | null>(null);
  // 筛选候选项沿用启用设置，登录或连接状态变化时仍可浏览历史。
  const enabledEngines = useMemo(() => new Set(engines), [engines]);
  const selection =
    selectedEngine !== null && enabledEngines.has(selectedEngine) ? selectedEngine : null;
  // 停用当前选中的 Agent 时回到全部，避免重新启用后意外恢复旧筛选。
  if (selection !== selectedEngine) setSelectedEngine(selection);
  const visibleEngines = useMemo(
    () => (selection === null ? enabledEngines : new Set([selection])),
    [enabledEngines, selection],
  );
  const enginesQuery = useMemo(() => [...visibleEngines].sort().join(","), [visibleEngines]);
  return {
    enabledEngines,
    selectedEngine: selection,
    setSelectedEngine,
    visibleEngines,
    enginesQuery,
  };
}

export type SidebarTaskEngineFilter = ReturnType<typeof useSidebarTaskEngines>;
