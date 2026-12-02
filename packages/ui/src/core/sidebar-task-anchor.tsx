import { forwardRef, type ComponentPropsWithoutRef } from "react";

// 路由仍停在原任务时，TanStack Link 会补写 aria-current；最终锚点以分屏焦点为准。
export const SidebarTaskAnchor = forwardRef<
  HTMLAnchorElement,
  ComponentPropsWithoutRef<"a"> & { taskActive: boolean }
>(function SidebarTaskAnchor({ className, taskActive, ...props }, ref) {
  return (
    <a
      {...props}
      className={className === undefined ? "relative" : `relative ${className}`}
      ref={ref}
      aria-current={taskActive ? "page" : undefined}
      data-sidebar-task-row=""
      data-status={taskActive ? "active" : undefined}
    />
  );
});
