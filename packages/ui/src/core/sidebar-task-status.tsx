import "./sidebar.css";

export type SidebarTaskStatusKind = "approval" | "input" | "running" | "completed" | "failed";

// 必须保持静态字面量类名，确保 Tailwind v4 扫描器始终生成全部语义色工具类。
const statusToneClassName: Readonly<Record<SidebarTaskStatusKind, string>> = {
  approval: "text-task-waiting",
  input: "text-task-waiting",
  running: "text-task-running",
  completed: "text-task-completed",
  failed: "text-task-failed",
};

// 14×14 实心几何圆内的镂空符号路径：与左侧 14px Agent 图标 1:1 平衡，无多余外圈底盘。
const statusPaths: Readonly<Record<Exclude<SidebarTaskStatusKind, "running">, string>> = {
  approval: "M8 4.4v4.1M8 11.4h.01",
  input: "M6.1 6.1a2 2 0 1 1 3.15 1.62c-.72.46-1.25.86-1.25 1.63M8 11.65h.01",
  completed: "M4.8 8.2 7 10.4 11.4 5.7",
  failed: "M5.6 5.6 10.4 10.4M10.4 5.6 5.6 10.4",
};

export function resolveSidebarTaskStatus(state: {
  attention: "approval" | "input" | "completed" | "failed" | null;
  isAwaitingApproval: boolean;
  isRunning: boolean;
  submissionFailed?: boolean;
}): SidebarTaskStatusKind | null {
  // 审批与待回答会阻塞当前 Turn，必须优先于运行态展示。
  if (state.isAwaitingApproval || state.attention === "approval") return "approval";
  if (state.attention === "input") return "input";
  if (state.isRunning) return "running";
  if (state.attention === "completed") return "completed";
  if (state.submissionFailed || state.attention === "failed") return "failed";
  return null;
}

let statusObserver: IntersectionObserver | undefined;

// 共享一个观察器，滚动时只切换进出视口的徽标，不触发任务列表的 React 更新。
function observeStatus(element: HTMLSpanElement | null) {
  if (!element || typeof IntersectionObserver === "undefined") return;
  statusObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      entry.target.toggleAttribute("data-offscreen", !entry.isIntersecting);
    }
  });
  statusObserver.observe(element);
  return () => {
    statusObserver?.unobserve(element);
    element.removeAttribute("data-offscreen");
  };
}

export function SidebarStatusBadge({
  className,
  hideOnMobile = false,
  kind,
  label,
}: Readonly<{
  className?: string | undefined;
  hideOnMobile?: boolean | undefined;
  kind: SidebarTaskStatusKind;
  label: string;
}>) {
  return (
    <span
      ref={
        kind === "running" || kind === "approval" || kind === "input" ? observeStatus : undefined
      }
      aria-label={label}
      className={`sidebar-status-indicator ${className?.includes("absolute") ? "" : "relative "}${hideOnMobile ? "hidden min-[761px]:inline-grid" : "inline-grid"} size-3.5 shrink-0 place-items-center ${statusToneClassName[kind]}${className ? ` ${className}` : ""}`}
      data-task-status={kind}
      role="status"
    >
      <svg
        aria-hidden="true"
        className={`${kind === "running" ? "sidebar-status-spinner block animate-[sidebar-status-spin_1s_linear_infinite] motion-reduce:animate-none" : `sidebar-status-${kind}`} size-3.5 shrink-0`}
        fill="none"
        focusable="false"
        viewBox="0 0 16 16"
      >
        {kind === "running" ? (
          <>
            <circle
              cx="8"
              cy="8"
              r="5.75"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="2"
            />
            <circle
              cx="8"
              cy="8"
              r="5.75"
              stroke="currentColor"
              pathLength="36"
              strokeDasharray="16 20"
              strokeLinecap="round"
              strokeWidth="2"
            />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" fill="currentColor" r="7" />
            <path
              d={statusPaths[kind]}
              stroke="var(--ui-color-task-glyph)"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={kind === "input" ? 1.75 : 1.95}
            />
          </>
        )}
      </svg>
    </span>
  );
}
