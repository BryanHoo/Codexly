import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import type { TaskRuntimeView } from "../conversation/runtime/use-task-runtime.js";

export const SplitTaskInteractionContext = createContext<ReadonlySet<string>>(new Set());
const ReportTaskInteractionContext = createContext<
  ((key: string, blocked: boolean) => void) | null
>(null);

export function SplitTaskInteractionProvider({ children }: { children: ReactNode }) {
  const [blockedTasks, setBlockedTasks] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((key: string, blocked: boolean) => {
    setBlockedTasks((previous) => {
      if (previous.has(key) === blocked) return previous;
      const next = new Set(previous);
      if (blocked) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  return (
    <ReportTaskInteractionContext value={report}>
      <SplitTaskInteractionContext value={blockedTasks}>{children}</SplitTaskInteractionContext>
    </ReportTaskInteractionContext>
  );
}

export function useReportSplitTaskInteraction(projectId: string, taskId: string | undefined, access: TaskRuntimeView["writeAccess"]) {
  const report = useContext(ReportTaskInteractionContext);
  const key = JSON.stringify([projectId, taskId]);
  // 侧栏的本地管理操作只受已确认的外部写入者限制，历史失败仍可清理任务。
  const blocked = access === "external";
  useLayoutEffect(() => {
    if (taskId === undefined) return;
    // 侧栏在窗口外渲染，单独同步低频写权限；不广播消息正文或整个任务 Store。
    report?.(key, blocked);
    return () => {
      report?.(key, false);
    };
  }, [blocked, key, report, taskId]);
}
