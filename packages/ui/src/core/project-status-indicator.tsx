import type { ProjectTaskStatus } from "@codexly/frontend-core/project-task-status";
import { SidebarStatusBadge } from "./sidebar-task-status.js";

type ProjectStatusIndicatorProps = Readonly<{
  hideOnMobile?: boolean;
  status: ProjectTaskStatus | undefined;
  labels: Readonly<Record<Exclude<ProjectTaskStatus, "input">, string> & { input?: string }>;
}>;

export function ProjectStatusIndicator({
  hideOnMobile = false,
  status,
  labels,
}: ProjectStatusIndicatorProps) {
  if (status === undefined) return null;
  return (
    <SidebarStatusBadge
      // 覆盖最右侧操作槽；悬停、聚焦及移动触屏隐藏，保持操作按钮和标题位置稳定。
      className="project-status pointer-events-none absolute right-[7px] group-hover/project:invisible group-focus-within/project:invisible [@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden"
      hideOnMobile={hideOnMobile}
      kind={status}
      label={status === "input" ? (labels.input ?? labels.approval) : labels[status]}
    />
  );
}
