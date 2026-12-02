import { agentEngineName } from "@codexly/protocol";
import { Clock3, FolderTree, Funnel } from "lucide-react";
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
          variant="ghost"
          size="icon-sm"
          type="button"
          aria-label={label}
          onClick={() => {
            onChange(view === "projects" ? "timeline" : "projects");
          }}
        >
          {view === "projects" ? (
            <Clock3 className="size-3.5 stroke-[1.5]" aria-hidden="true" />
          ) : (
            <FolderTree className="size-3.5 stroke-[1.5]" aria-hidden="true" />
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
              className={selectedEngine === null ? undefined : "bg-control-active text-brand"}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <Funnel className="size-3.5" aria-hidden="true" />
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
          {enabledEngines.size > 0 ? <DropdownMenuSeparator /> : null}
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
      <h2 className="text-body-small font-semibold text-foreground" id="projects-title">
        {title}
      </h2>
      <div className="flex shrink-0 items-center gap-0.5">
        <SidebarTaskViewToggle {...toggle} />
        {children}
      </div>
    </div>
  );
}
