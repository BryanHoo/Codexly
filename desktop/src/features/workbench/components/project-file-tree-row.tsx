import type { ItemInstance } from "@headless-tree/core";
import type { ProjectFileSearchEntry, ProjectOpenApp, ProjectOpenAppId } from "@/protocol/index.js";
import type { CodexlyFileTreeClient } from "../../projects/project-query-contracts.js";
import type { collectVisibleProjectFileTreeChangeStats } from "./project-file-tree-changes.js";
import type { ProjectFileTreeItem } from "./project-file-tree-model.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import type { ProjectFileTree } from "@codexly/protocol";
import { ChevronRight, File, Folder, FolderOpen, LoaderCircle, RefreshCw } from "lucide-react";
import { memo, useRef, type HTMLAttributes, type RefCallback } from "react";
import { i18n } from "../../../i18n/i18n.js";
import { FileTreeActions } from "../../../shared/components/agent/file-tree.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  TooltipLabel,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import { getProjectFileTreeItemName } from "./project-file-tree-model.js";
import { ProjectFileTreeChangeIndicator } from "./project-file-tree-changes.js";
import { ProjectFileTreeRootActions } from "./workbench-inspector-file-tree.js";
import { ProjectOpenContextMenu, ProjectOpenDropdownMenu } from "./project-open-menu.js";
import { createProjectFileTreeOpenTarget } from "./project-file-tree-open-target.js";
import { openProjectFileInNewWindow } from "../project-file-popup.js";
import { useProjectFileMutations } from "./use-project-file-mutations.js";
import { useProjectFileCreation } from "./use-project-file-creation.js";
const PROJECT_FILE_TREE_INDENT_PX = 16;
type TreeItemProps = HTMLAttributes<HTMLDivElement> & Readonly<{ ref?: RefCallback<HTMLElement> }>;
type ProjectFileTreeRowProps = Readonly<{
  changeStatsByPath: ReturnType<typeof collectVisibleProjectFileTreeChangeStats>;
  client: CodexlyFileTreeClient;
  item: ItemInstance<ProjectFileTreeItem>;
  onOpenProjectPath: (appId: ProjectOpenAppId, path?: string) => void;
  onReferenceProjectPath: (entry: ProjectFileSearchEntry) => void;
  onRefreshDirectory: (path: string | null, serverTree?: ProjectFileTree) => void | Promise<void>;
  onRefreshProject: () => unknown;
  onSelect: (id: string) => void;
  projectOpenApps: readonly ProjectOpenApp[];
  projectOpenPending: boolean;
  projectId: string;
  projectPath: string;
  projectRootId: string;
  projectRefreshing: boolean;
}>;

export const ProjectFileTreeRow = memo(function ProjectFileTreeRow({
  changeStatsByPath,
  client,
  item,
  onOpenProjectPath,
  onReferenceProjectPath,
  onRefreshDirectory,
  onRefreshProject,
  onSelect,
  projectOpenApps,
  projectOpenPending,
  projectId,
  projectPath,
  projectRootId,
  projectRefreshing,
}: ProjectFileTreeRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const data = item.getItemData();
  const name = getProjectFileTreeItemName(data);
  const target = createProjectFileTreeOpenTarget(data, { id: projectRootId, path: projectPath });
  const openInNewWindow =
    target?.type === "file"
      ? () => {
          openProjectFileInNewWindow({
            onOpenSystemDefault: (path) => {
              onOpenProjectPath("system-default", path);
            },
            projectId,
            reference: { lineNumber: null, path: target.path },
            rootPath: projectPath,
          });
        }
      : undefined;
  const openRoot = (appId: ProjectOpenAppId) => {
    onOpenProjectPath(appId);
  };
  const openTarget = data.kind === "root" ? openRoot : onOpenProjectPath;
  const { ref: itemRef, ...itemProps } = item.getProps() as TreeItemProps;
  const level = item.getItemMeta().level;
  const isFolder = item.isFolder();
  const isExpanded = item.isExpanded();
  const isLoading = item.isLoading();
  const refreshName = data.kind === "status" ? data.name : name;
  const changeStats = data.kind === "entry" ? changeStatsByPath.get(data.path) : undefined;
  const fileMutations = useProjectFileMutations({
    client,
    name,
    onRefreshDirectory,
    path: data.kind === "entry" ? data.path : null,
    projectId,
    projectPath,
    targetType: data.type === "status" ? "file" : data.type,
  });

  const creation = useProjectFileCreation({
    client,
    projectId,
    projectPath,
    parentPath: data.kind === "entry" ? data.path : null,
    returnFocus: rowRef,
    onCreated: ({ tree }) => {
      // Headless Tree 在加载子项时忽略 expand；先刷新完成，再展开目标父目录。
      void Promise.resolve(onRefreshDirectory(tree.path, tree)).then(() => {
        item.expand();
      });
    },
  });
  const createActions = isFolder
    ? { onCreateFile: creation.openCreateFile, onCreateDirectory: creation.openCreateDirectory }
    : {};

  if (data.kind === "status") {
    return (
      <div
        {...itemProps}
        className={`flex h-7 items-center gap-2 pr-1.5 text-caption ${data.status === "error" ? "text-diff-removed" : "text-muted-foreground"}`}
        ref={itemRef}
        style={{ paddingLeft: level * PROJECT_FILE_TREE_INDENT_PX + 6 }}
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {data.status === "error" ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label={i18n.t("inspector.refreshFolder", {
                  name: refreshName,
                  ns: "conversation",
                })}
                onClick={(event) => {
                  event.stopPropagation();
                  void onRefreshDirectory(data.directoryPath);
                }}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <RefreshCw aria-hidden="true" className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {i18n.t("inspector.refreshFolder", {
                name: refreshName,
                ns: "conversation",
              })}
            </TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    );
  }

  const row = (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Headless Tree 通过 itemProps 注入完整 treeitem 键盘与 ARIA 属性。
    <div
      {...itemProps}
      className={`inspector-tree-row group/file-tree-node flex h-7 w-full items-center gap-1 rounded-control pr-1.5 text-left transition-colors hover:bg-control-hover focus-visible:shadow-focus focus-visible:outline-none ${item.isSelected() ? "bg-control" : ""}`}
      onContextMenu={(event) => {
        itemProps.onContextMenu?.(event);
        onSelect(item.getId());
      }}
      onKeyDown={(event) => {
        itemProps.onKeyDown?.(event);
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          item.primaryAction();
          if (isFolder) {
            if (isExpanded) item.collapse();
            else item.expand();
          }
        }
      }}
      ref={(node) => {
        rowRef.current = node;
        itemRef?.(node);
      }}
      style={{ paddingLeft: level * PROJECT_FILE_TREE_INDENT_PX + 2 }}
    >
      {isFolder ? (
        <Button
          aria-label={i18n.t(
            isExpanded ? "agentComponents.folderCollapse" : "agentComponents.folderExpand",
            { name, ns: "conversation" },
          )}
          className="inline-grid size-5 shrink-0 place-items-center rounded-control text-muted-foreground hover:text-foreground focus-visible:shadow-focus focus-visible:outline-none"
          onClick={(event) => {
            event.stopPropagation();
            if (isExpanded) item.collapse();
            else item.expand();
          }}
          size="embedded"
          type="button"
          variant="embedded"
        >
          {isLoading ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : (
            <ChevronRight
              aria-hidden="true"
              className={`inspector-tree-chevron size-3.5 ${isExpanded ? "rotate-90" : ""}`}
            />
          )}
        </Button>
      ) : (
        <span aria-hidden="true" className="size-5 shrink-0" />
      )}
      {isFolder ? (
        isExpanded ? (
          <FolderOpen aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
        ) : (
          <Folder aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
        )
      ) : (
        <File aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <TooltipLabel tip={formatDisplayPath(data.kind === "entry" ? data.path : name)}>
        <span className={`min-w-0 flex-1 truncate ${data.kind === "root" ? "font-medium" : ""}`}>
          {name}
        </span>
      </TooltipLabel>
      {data.kind === "entry" && changeStats !== undefined ? (
        <ProjectFileTreeChangeIndicator path={data.path} stats={changeStats} />
      ) : null}
      {data.kind === "root" ? (
        <ProjectFileTreeRootActions
          projectId={projectId}
          onCreateFile={creation.openCreateFile}
          onCreateDirectory={creation.openCreateDirectory}
          onMenuOpen={() => {
            onSelect(item.getId());
          }}
          onOpenProjectPath={onOpenProjectPath}
          onReferenceProjectPath={onReferenceProjectPath}
          onRefreshProject={onRefreshProject}
          projectName={name}
          projectOpenApps={projectOpenApps}
          projectOpenPending={projectOpenPending}
          projectPath={projectPath}
          refreshing={projectRefreshing}
        />
      ) : target === null ? null : (
        <FileTreeActions>
          <ProjectOpenDropdownMenu
            {...createActions}
            apps={projectOpenApps}
            isPending={projectOpenPending}
            onDelete={fileMutations.openDelete}
            onOpen={() => {
              onSelect(item.getId());
            }}
            {...(openInNewWindow === undefined ? {} : { onOpenInNewWindow: openInNewWindow })}
            onReference={onReferenceProjectPath}
            onRename={fileMutations.openRename}
            onSelect={onOpenProjectPath}
            target={target}
          />
        </FileTreeActions>
      )}
    </div>
  );

  const menuRow =
    target === null ? (
      row
    ) : (
      <ProjectOpenContextMenu
        remote={data.kind === "root" ? { projectId, rootPath: projectPath } : undefined}
        {...createActions}
        apps={projectOpenApps}
        isPending={projectOpenPending}
        onOpen={() => {
          onSelect(item.getId());
        }}
        onReference={onReferenceProjectPath}
        {...(openInNewWindow === undefined ? {} : { onOpenInNewWindow: openInNewWindow })}
        onSelect={openTarget}
        target={target}
        {...(data.kind === "entry"
          ? { onDelete: fileMutations.openDelete, onRename: fileMutations.openRename }
          : {})}
      >
        {row}
      </ProjectOpenContextMenu>
    );
  return (
    <>
      {menuRow}
      {fileMutations.dialog}
      {creation.dialog}
    </>
  );
});
