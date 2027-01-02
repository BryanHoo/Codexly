import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { ComposerPromptProjectsContext } from "@codexly/ui/core/composer-submit-actions";
import { useProjectRouteId } from "@codexly/ui/core/server-scope";
import type { Project } from "@codexly/protocol";
import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";

export const SplitTaskInteractionContext = createContext<ReadonlyMap<string, number>>(new Map());
const ReportTaskInteractionContext = createContext<
  ((key: string, blocked: boolean) => void) | null
>(null);

export function SplitTaskInteractionProvider({ children }: { children: ReactNode }) {
  const [blockedTasks, setBlockedTasks] = useState<ReadonlyMap<string, number>>(() => new Map());
  const report = useCallback((key: string, blocked: boolean) => {
    setBlockedTasks((previous) => {
      // 同一任务可能同时在多个窗格出现。每份外部写入占用只释放自己登记的那一次。
      const count = (previous.get(key) ?? 0) + (blocked ? 1 : -1);
      const next = new Map(previous);
      if (count > 0) next.set(key, count);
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

export function useReportSplitTaskInteraction(
  projectId: string,
  taskId: string | undefined,
  access: TaskRuntimeView["writeAccess"],
) {
  const report = useContext(ReportTaskInteractionContext);
  const routeId = useProjectRouteId(projectId);
  // 历史读取失败仍允许清理，只有已确认的外部写入者才限制本地管理操作。
  const key =
    taskId !== undefined && access === "external" ? JSON.stringify([routeId, taskId]) : null;
  useLayoutEffect(() => {
    if (key === null || !report) return;
    report(key, true);
    return () => {
      report(key, false);
    };
  }, [key, report]);
  return key;
}

// 只广播被锁定任务的稳定身份，避免侧栏订阅流式正文或完整 Runtime。
export const TaskInteractionContext = createContext<string | null>(null);
export function useTaskInteractionBlocked(projectId: string, taskId: string | undefined): boolean {
  const local = useContext(TaskInteractionContext);
  const split = useContext(SplitTaskInteractionContext);
  const routeId = useProjectRouteId(projectId);
  if (taskId === undefined || (local === null && split.size === 0)) return false;
  const key = JSON.stringify([routeId, taskId]);
  return local === key || split.has(key);
}

export function WorkbenchTaskScope({
  access,
  children,
  projects,
  projectId,
  taskId,
}: Readonly<{
  access: TaskRuntimeView["writeAccess"];
  children: ReactNode;
  projects: readonly Project[];
  projectId: string;
  taskId: string | undefined;
}>) {
  const blockedTask = useReportSplitTaskInteraction(projectId, taskId, access);
  return (
    <ComposerPromptProjectsContext value={projects}>
      <TaskInteractionContext value={blockedTask}>{children}</TaskInteractionContext>
    </ComposerPromptProjectsContext>
  );
}
