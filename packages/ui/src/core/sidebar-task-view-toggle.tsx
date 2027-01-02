import { useProjectRouteId } from "./server-scope.js";
import { agentEngineName } from "@codexly/protocol";
import { FolderTree, Funnel, List } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  readSidebarTaskView,
  writeSidebarTaskView,
  type SidebarTaskView,
} from "@codexly/frontend-core/sidebar-task-view";
import { Button } from "./button.js";
import { AgentEngineIcon } from "./agent-engine-icon.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./dropdown-menu.js";
import type { SidebarTaskEngineFilter } from "./sidebar-task-visibility.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";

// 列表、文件树和漏斗的轮廓更接近画布边缘，缩小 SVG 以匹配「＋」的视觉尺寸。
const sidebarHeaderIconSize = "size-2.75";

export function useSidebarTaskView(storage: Parameters<typeof readSidebarTaskView>[0]) {
  const [view, setView] = useState(() => readSidebarTaskView(storage));
  const changeView = (next: SidebarTaskView) => {
    writeSidebarTaskView(storage, next);
    setView(next);
  };
  return [view, changeView] as const;
}

export function SidebarTaskViewToggle({
  view,
  onChange,
  labels,
}: Readonly<{
  view: SidebarTaskView;
  onChange: (view: SidebarTaskView) => void;
  labels: Readonly<{ timeline: string; projects: string }>;
}>) {
  const label = view === "projects" ? labels.timeline : labels.projects;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          className="text-muted-foreground hover:text-foreground"
          variant="ghost"
          size="icon-sm"
          type="button"
          aria-label={label}
          onClick={() => {
            onChange(view === "projects" ? "timeline" : "projects");
          }}
        >
          {view === "projects" ? (
            <List className={sidebarHeaderIconSize} aria-hidden="true" />
          ) : (
            <FolderTree className={sidebarHeaderIconSize} aria-hidden="true" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function SidebarTaskAgentFilter({
  filter: { enabledEngines, selectedEngine, setSelectedEngine },
  labels,
}: Readonly<{
  filter: SidebarTaskEngineFilter;
  labels: Readonly<{ filter: string; allAgents: string }>;
}>) {
  // 启用的 Agent 不足两个时没有可切换的筛选项，直接省去菜单入口。
  if (enabledEngines.size < 2) return null;

  const label =
    selectedEngine === null
      ? labels.filter
      : `${labels.filter} · ${agentEngineName(selectedEngine)}`;
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={label}
              className={
                selectedEngine === null
                  ? "text-muted-foreground hover:text-foreground"
                  : "bg-control-active text-brand"
              }
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <Funnel className={sidebarHeaderIconSize} aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        aria-label={labels.filter}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[calc(100vw-1rem)] overflow-y-auto"
      >
        <DropdownMenuRadioGroup value={selectedEngine ?? "all"}>
          <DropdownMenuRadioItem
            indicator="check"
            onSelect={() => {
              setSelectedEngine(null);
            }}
            value="all"
          >
            <Funnel className="size-3.5" aria-hidden="true" />
            {labels.allAgents}
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {[...enabledEngines].map((engine) => (
            <DropdownMenuRadioItem
              indicator="check"
              key={engine}
              onSelect={() => {
                setSelectedEngine(engine);
              }}
              value={engine}
            >
              <span aria-hidden="true" className="shrink-0">
                <AgentEngineIcon engine={engine} />
              </span>
              <span className="min-w-0 truncate">{agentEngineName(engine)}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SidebarTaskViewHeader({
  title,
  children,
  ...toggle
}: Parameters<typeof SidebarTaskViewToggle>[0] & Readonly<{ title: string; children: ReactNode }>) {
  return (
    <div className="flex h-8 min-w-0 w-full shrink-0 items-center justify-between pl-2">
      <h2
        className="text-caption font-semibold text-muted-foreground"
        id={useProjectRouteId("projects-title")}
      >
        {title}
      </h2>
      <div className="flex shrink-0 items-center gap-0.5">
        <SidebarTaskViewToggle {...toggle} />
        {children}
      </div>
    </div>
  );
}
