import type { ProjectTaskStatus } from "@codexly/frontend-core/project-task-status";
import { SidebarStatusBadge } from "./sidebar-task-status.js";

type ProjectStatusIndicatorProps = Readonly<{
  status: ProjectTaskStatus | undefined;
  labels: Readonly<Record<Exclude<ProjectTaskStatus, "input">, string> & { input?: string }>;
}>;

export function ProjectStatusIndicator({ status, labels }: ProjectStatusIndicatorProps) {
  if (status === undefined) return null;
  return (
    <SidebarStatusBadge
      // 覆盖最右侧操作槽；悬停、聚焦或触屏常显操作时隐藏，窄窗口仍按输入设备判断，保持操作按钮和标题位置稳定。
      className="project-status pointer-events-none absolute right-[7px] group-hover/project:invisible group-focus-within/project:invisible [@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden"
      kind={status}
      label={status === "input" ? (labels.input ?? labels.approval) : labels[status]}
    />
  );
}
