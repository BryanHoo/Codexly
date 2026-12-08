import { TooltipLabel } from "../core/tooltip.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../core/collapsible.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";

import { useAgentTranslation } from "./locale.js";
import { Button } from "../core/button.js";

type FileTreeContextValue = Readonly<{
  expandedPaths: Set<string>;
  onSelect: ((path: string) => void) | undefined;
  selectedPath: string | undefined;
  togglePath: (path: string) => void;
}>;

const emptyExpandedPaths = new Set<string>();
const FileTreeContext = createContext<FileTreeContextValue>({
  expandedPaths: emptyExpandedPaths,
  onSelect: undefined,
  selectedPath: undefined,
  togglePath: () => undefined,
});

export type FileTreeProps = Omit<HTMLAttributes<HTMLDivElement>, "onSelect"> &
  Readonly<{
    defaultExpanded?: Set<string>;
    expanded?: Set<string>;
    onExpandedChange?: (expanded: Set<string>) => void;
    onSelect?: (path: string) => void;
    selectedPath?: string;
  }>;

export function FileTree({
  children,
  className = "",
  defaultExpanded = emptyExpandedPaths,
  expanded: controlledExpanded,
  onExpandedChange,
  onSelect,
  selectedPath,
  ...props
}: FileTreeProps) {
  const [internalExpanded, setInternalExpanded] = useState(() => new Set(defaultExpanded));
  const expandedPaths = controlledExpanded ?? internalExpanded;
  const togglePath = useCallback(
    (path: string) => {
      const nextExpanded = new Set(expandedPaths);
      if (nextExpanded.has(path)) {
        nextExpanded.delete(path);
      } else {
        nextExpanded.add(path);
      }
      if (controlledExpanded === undefined) {
        setInternalExpanded(nextExpanded);
      }
      onExpandedChange?.(nextExpanded);
    },
    [controlledExpanded, expandedPaths, onExpandedChange],
  );
  const contextValue = useMemo(
    () => ({ expandedPaths, onSelect, selectedPath, togglePath }),
    [expandedPaths, onSelect, selectedPath, togglePath],
  );

  return (
    <FileTreeContext.Provider value={contextValue}>
      <div
        className={`w-full font-mono text-label text-foreground ${className}`}
        data-ai-file-tree=""
        role="tree"
        {...props}
      >
        {children}
      </div>
    </FileTreeContext.Provider>
  );
}

export type FileTreeIconProps = HTMLAttributes<HTMLSpanElement>;

export function FileTreeIcon({ className = "", ...props }: FileTreeIconProps) {
  return <span className={`shrink-0 ${className}`} {...props} />;
}

export type FileTreeNameProps = HTMLAttributes<HTMLSpanElement>;

export function FileTreeName({ className = "", ...props }: FileTreeNameProps) {
  return <span className={`min-w-0 flex-1 truncate ${className}`} {...props} />;
}

function formatTwoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function FileTreeModifiedTime({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  // 用本地时间的固定宽度字段，让不同日期的数字和分隔符纵向对齐。
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = formatTwoDigits(date.getMonth() + 1);
  const day = formatTwoDigits(date.getDate());
  const hour = formatTwoDigits(date.getHours());
  const minute = formatTwoDigits(date.getMinutes());
  return (
    <time
      className="max-w-[50%] shrink-0 text-right text-caption text-muted-foreground tabular-nums"
      dateTime={date.toISOString()}
    >
      {`${year}-${month}-${day} ${hour}:${minute}`}
    </time>
  );
}

export type FileTreeFolderProps = HTMLAttributes<HTMLDivElement> &
  Readonly<{
    modifiedAtMs?: number | undefined;
    name: string;
    path: string;
    selectionControl?: ReactNode;
    trailing?: ReactNode;
  }>;

export function FileTreeFolder({
  children,
  className = "",
  modifiedAtMs,
  name,
  path,
  selectionControl,
  trailing,
  ...props
}: FileTreeFolderProps) {
  const { expandedPaths, onSelect, selectedPath, togglePath } = useContext(FileTreeContext);
  const { t } = useAgentTranslation();
  const isExpanded = expandedPaths.has(path);
  const isSelected = selectedPath === path;
  const selectFolder = () => {
    togglePath(path);
    onSelect?.(path);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    if ((event.key === "ArrowRight" && !isExpanded) || (event.key === "ArrowLeft" && isExpanded)) {
      event.preventDefault();
      togglePath(path);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectFolder();
    }
  };

  return (
    <Collapsible
      open={isExpanded}
      onOpenChange={() => {
        togglePath(path);
      }}
      aria-expanded={isExpanded}
      aria-selected={isSelected}
      className={className}
      onKeyDown={handleKeyDown}
      role="treeitem"
      tabIndex={0}
      {...props}
    >
      <div
        className={`group/file-tree-node flex min-h-7 w-full items-center gap-1 rounded-control px-1.5 text-left transition-colors hover:bg-control-hover ${isSelected ? "bg-control" : ""}`}
      >
        <CollapsibleTrigger asChild>
          <Button
            aria-label={t(
              isExpanded ? "agentComponents.folderCollapse" : "agentComponents.folderExpand",
              {
                name,
              },
            )}
            className="inline-grid size-5 shrink-0 place-items-center rounded-control text-muted-foreground hover:text-foreground focus-visible:shadow-focus focus-visible:outline-none"
            size="embedded"
            type="button"
            variant="embedded"
          >
            <ChevronRight
              aria-hidden="true"
              className={`size-3.5 transition-transform ${isExpanded ? "rotate-90" : ""}`}
            />
          </Button>
        </CollapsibleTrigger>
        {selectionControl}
        <Button
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none"
          contentAlign="start"
          onClick={selectFolder}
          size="embedded"
          type="button"
          variant="embedded"
        >
          <FileTreeIcon>
            {isExpanded ? (
              <FolderOpen aria-hidden="true" className="size-3.5 text-brand" />
            ) : (
              <Folder aria-hidden="true" className="size-3.5 text-brand" />
            )}
          </FileTreeIcon>
          <TooltipLabel tip={name}>
            <FileTreeName>{name}</FileTreeName>
          </TooltipLabel>
        </Button>
        {trailing}
        {modifiedAtMs === undefined ? null : <FileTreeModifiedTime timestamp={modifiedAtMs} />}
      </div>
      <CollapsibleContent className="ml-3 border-l border-separator pl-1" role="group">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

export type FileTreeFileProps = HTMLAttributes<HTMLDivElement> &
  Readonly<{
    icon?: ReactNode;
    modifiedAtMs?: number | undefined;
    name: string;
    path: string;
    trailing?: ReactNode;
  }>;

export function FileTreeFile({
  children,
  className = "",
  icon,
  modifiedAtMs,
  name,
  path,
  trailing,
  ...props
}: FileTreeFileProps) {
  const { onSelect, selectedPath } = useContext(FileTreeContext);
  const isSelected = selectedPath === path;
  const selectFile = () => {
    onSelect?.(path);
  };

  return (
    <div
      aria-selected={isSelected}
      className={`group/file-tree-node flex min-h-7 cursor-pointer items-center gap-1.5 rounded-control px-1.5 transition-colors hover:bg-control-hover focus-visible:shadow-focus focus-visible:outline-none ${isSelected ? "bg-control" : ""} ${className}`}
      onClick={selectFile}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectFile();
        }
      }}
      role="treeitem"
      tabIndex={0}
      {...props}
    >
      {children ?? (
        <>
          <span aria-hidden="true" className="size-5 shrink-0" />
          <FileTreeIcon>
            {icon ?? <File aria-hidden="true" className="size-3.5 text-muted-foreground" />}
          </FileTreeIcon>
          <TooltipLabel tip={formatDisplayPath(path)}>
            <FileTreeName>{name}</FileTreeName>
          </TooltipLabel>
        </>
      )}
      {trailing}
      {modifiedAtMs === undefined ? null : <FileTreeModifiedTime timestamp={modifiedAtMs} />}
    </div>
  );
}

export type FileTreeActionsProps = HTMLAttributes<HTMLDivElement>;

function stopPropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

export function FileTreeActions({ className = "", ...props }: FileTreeActionsProps) {
  return (
    // 容器只阻止内部按钮事件触发文件行选择，本身不是新的交互控件。
    <div
      className={`ml-auto flex items-center gap-1 ${className}`}
      onClick={stopPropagation}
      onKeyDown={stopPropagation}
      role="group"
      {...props}
    />
  );
}
