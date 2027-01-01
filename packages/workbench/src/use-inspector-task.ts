import { useMemo, useEffect, useRef, useSyncExternalStore } from "react";
import type { TaskStore } from "@codexly/client/runtime/task-store";
import {
  deriveWorkbenchInspectorContextActivation,
  type WorkbenchInspectorContextArtifactState,
  type WorkbenchInspectorTab,
} from "./workbench-inspector-activation.js";
import {
  createInspectorTaskSelector,
  type InspectorTask,
} from "@codexly/frontend-core/task-view-selectors";

const noSubscription = () => () => undefined;
const noTask = () => undefined;

export function useInspectorTask(
  store: TaskStore | undefined,
  open: boolean,
  fallback: InspectorTask | undefined,
) {
  const active = open ? store : undefined;
  const read = useMemo(() => {
    if (!active) return noTask;
    // 关闭面板即释放投影。用原视图选择器缓存快照，无需创建一个空的任务 Store。
    const select = createInspectorTaskSelector();
    return () => select(active.getState());
  }, [active]);
  return useSyncExternalStore(active?.subscribe ?? noSubscription, read, read) ?? fallback;
}

export function useInspectorContextActivation(
  scopeKey: string,
  task: Pick<InspectorTask, "goal" | "plan"> | undefined,
  setTab: (tab: WorkbenchInspectorTab) => void,
) {
  const previous = useRef<WorkbenchInspectorContextArtifactState | undefined>(undefined);
  const present = task !== undefined;
  const goal = task?.goal != null;
  const plan = task?.plan != null;
  useEffect(() => {
    // 历史任务、面板重开及首个快照只建立基线。仅同一面板可见期间新增内容才自动选择上下文。
    const next = present ? { scopeKey, goal, plan } : undefined;
    const prior = previous.current;
    previous.current = next;
    if (prior && next && deriveWorkbenchInspectorContextActivation(prior, next).activateContext)
      setTab("context");
  }, [scopeKey, present, goal, plan, setTab]);
}
