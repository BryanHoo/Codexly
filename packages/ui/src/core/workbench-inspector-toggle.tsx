import { Braces, Folder, GitBranch, History, PanelRight, type LucideIcon } from "lucide-react";
import { useContext, type RefObject } from "react";
import { Button } from "./button.js";
import { useSplitInspector } from "./split-inspector.js";
import { SplitPaneContext } from "./split-workspace.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";

export const workbenchInspectorTabIcons = {
  project: Folder,
  changes: GitBranch,
  context: Braces,
  history: History,
} as const;

type InspectorSection = keyof typeof workbenchInspectorTabIcons;

function isInspectorSection(value: string): value is InspectorSection {
  return Object.hasOwn(workbenchInspectorTabIcons, value);
}

export function focusWorkbenchInspectorToggle(shell: HTMLElement | null) {
  const outerShell = shell?.closest('.workbench-shell[data-embedded="false"]');
  const activePane = outerShell?.querySelector('.split-workspace-pane[data-active="true"]');
  const railToggle = outerShell?.querySelector<HTMLButtonElement>(
    ":scope > .workbench-inspector-rail [data-workbench-inspector-expand]",
  );
  // 宽屏的入口在外层竖栏，移动端的入口在活动窗格顶栏。
  const visibleToggle = railToggle?.getClientRects().length
    ? railToggle
    : (activePane ?? outerShell)?.querySelector<HTMLButtonElement>(
        "[data-workbench-inspector-expand]",
      );
  visibleToggle?.focus({ preventScroll: true });
}

function useFocusOpenedInspector(shellRef: RefObject<HTMLDivElement | null>) {
  const inspector = useSplitInspector();
  return () => {
    // 分屏右栏挂载在外层工作台，展开后把焦点移到当前标签。
    const shell = inspector?.target ?? shellRef.current;
    requestAnimationFrame(() => {
      const panel = shell?.querySelector(".workbench-inspector");
      const target =
        panel?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]') ??
        panel?.querySelector<HTMLButtonElement>("[data-workbench-inspector-close]");
      target?.focus({ preventScroll: true });
    });
  };
}

function InspectorButton({
  className,
  id,
  icon: Icon,
  label,
  open,
  onClick,
  shortcut,
}: Readonly<{
  className?: string | undefined;
  id?: string | undefined;
  icon: LucideIcon;
  label: string;
  open: boolean;
  onClick: () => void;
  shortcut?: boolean;
}>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-expanded={open}
          aria-label={label}
          className={className}
          data-workbench-inspector-expand={open || shortcut ? undefined : ""}
          id={id}
          onClick={onClick}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side={shortcut ? "left" : "bottom"}>{label}</TooltipContent>
    </Tooltip>
  );
}

export function WorkbenchInspectorToggle({
  className,
  label,
  open,
  onOpen,
  onClose,
  shellRef,
}: Readonly<{
  className?: string | undefined;
  label: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  shellRef: RefObject<HTMLDivElement | null>;
}>) {
  const pane = useContext(SplitPaneContext);
  const focusOpenedInspector = useFocusOpenedInspector(shellRef);
  return (
    <InspectorButton
      className={className}
      id={open && !pane?.multiple ? "workbench-inspector-toggle" : undefined}
      icon={PanelRight}
      label={label}
      open={open}
      onClick={
        open
          ? onClose
          : () => {
              onOpen();
              focusOpenedInspector();
            }
      }
    />
  );
}

export function WorkbenchInspectorCollapse({
  label,
  onClose,
}: Readonly<{ label: string; onClose: () => void }>) {
  const pane = useContext(SplitPaneContext);
  return (
    <InspectorButton
      id={pane?.multiple ? undefined : "workbench-inspector-toggle"}
      icon={PanelRight}
      label={label}
      open
      onClick={onClose}
    />
  );
}

export function WorkbenchInspectorRail({
  label,
  expandLabel,
  tabs,
  getTabLabel,
  onSelectTab,
  onOpen,
  shellRef,
  wideOnly,
}: Readonly<{
  label: string;
  expandLabel: string;
  tabs: readonly string[];
  getTabLabel: (tab: InspectorSection) => string;
  onSelectTab: (tab: InspectorSection) => void;
  onOpen: () => void;
  shellRef: RefObject<HTMLDivElement | null>;
  wideOnly?: boolean;
}>) {
  const focusOpenedInspector = useFocusOpenedInspector(shellRef);
  const openTab = (tab?: InspectorSection) => {
    // 快捷入口切换标签，顶部展开按钮恢复上一次标签。
    if (tab !== undefined) onSelectTab(tab);
    onOpen();
    focusOpenedInspector();
  };
  return (
    <div
      className="workbench-inspector-rail"
      data-wide-only={wideOnly ? "" : undefined}
      role="group"
      aria-label={label}
    >
      <InspectorButton
        id="workbench-inspector-toggle"
        icon={PanelRight}
        label={expandLabel}
        open={false}
        onClick={() => {
          openTab();
        }}
      />
      {tabs.filter(isInspectorSection).map((tab) => (
        <InspectorButton
          key={tab}
          icon={workbenchInspectorTabIcons[tab]}
          label={getTabLabel(tab)}
          open={false}
          shortcut
          onClick={() => {
            openTab(tab);
          }}
        />
      ))}
    </div>
  );
}
