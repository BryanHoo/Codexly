import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { splitPaneKey, type SplitPaneIdentity } from "./split-workspace.js";

// 同一任务 ID 可以同时存在于多台服务器。只有路由和跨窗格状态需要前缀，SDK 始终接收原始项目 ID。
export function projectRouteId(projectId: string, connectionId?: string): string {
  return connectionId ? `~${connectionId}~${projectId}` : projectId;
}

export function parseProjectRouteId(value: string) {
  const match = /^~([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})~(.+)$/u.exec(value);
  return { connectionId: match?.[1], projectId: match?.[2] ?? value };
}

export function getDraftRoute(projectId: string) {
  return projectId === TEMPORARY_TASK_SCOPE_ID
    ? { to: "/temporary" as const }
    : { params: { projectId }, to: "/p/$projectId" as const };
}

// 临时会话没有项目目录，所有入口只能跳到对应的临时会话路由。
export function getTaskRoute(projectId: string, taskId: string) {
  return projectId === TEMPORARY_TASK_SCOPE_ID
    ? { params: { taskId }, to: "/temporary/t/$taskId" as const }
    : { params: { projectId, taskId }, to: "/p/$projectId/t/$taskId" as const };
}

const SPLIT_TASK_NAVIGATION_EVENT = "codexly:split-task-navigation";
const TASK_CHAT_NAVIGATION_EVENT = "codexly:task-chat-navigation";
type TaskPane = SplitPaneIdentity & { taskId: string };

// 仅存活工作区登记轻量离开保护；不保存正文，卸载时按函数身份注销。
const leaveGuards = new Map<string, () => boolean | Promise<boolean>>();
export function registerTaskLeaveGuard(
  pane: SplitPaneIdentity,
  guard: () => boolean | Promise<boolean>,
): () => void {
  const key = splitPaneKey(pane);
  leaveGuards.set(key, guard);
  return () => {
    if (leaveGuards.get(key) === guard) leaveGuards.delete(key);
  };
}
export function confirmTaskProjectChange(
  previous: SplitPaneIdentity,
  next: SplitPaneIdentity,
): boolean | Promise<boolean> {
  return previous.projectId === next.projectId
    ? true
    : (leaveGuards.get(splitPaneKey(previous))?.() ?? true);
}

export function revealTaskChat(pane: SplitPaneIdentity): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<string>(TASK_CHAT_NAVIGATION_EVENT, { detail: splitPaneKey(pane) }),
  );
}

export function subscribeTaskChatNavigation(key: string, reveal: () => void): () => void {
  const listener = (event: Event) => {
    if ((event as CustomEvent<string>).detail === key) reveal();
  };
  window.addEventListener(TASK_CHAT_NAVIGATION_EVENT, listener);
  return () => {
    window.removeEventListener(TASK_CHAT_NAVIGATION_EVENT, listener);
  };
}

export function requestSplitTaskNavigation(pane: TaskPane): boolean {
  if (typeof window === "undefined") return false;
  // 同步确认工作区是否接管；未挂载或不支持分屏时，调用方立即回退到平台路由。
  return !window.dispatchEvent(
    new CustomEvent<TaskPane>(SPLIT_TASK_NAVIGATION_EVENT, { detail: pane, cancelable: true }),
  );
}

export function subscribeSplitTaskNavigation(select: (pane: TaskPane) => boolean): () => void {
  const listener = (event: Event) => {
    if (!event.defaultPrevented && select((event as CustomEvent<TaskPane>).detail)) {
      // preventDefault 只表示任务已被工作区接管，不改变浏览器历史或页面焦点。
      event.preventDefault();
    }
  };
  window.addEventListener(SPLIT_TASK_NAVIGATION_EVENT, listener);
  return () => {
    window.removeEventListener(SPLIT_TASK_NAVIGATION_EVENT, listener);
  };
}
