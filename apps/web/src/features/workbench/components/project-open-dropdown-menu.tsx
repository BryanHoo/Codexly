import { ProjectOpenAppIcon } from "@codexly/ui/core/project-open-app-icon";
import {
  ProjectRemoteRepositoryMenuItem,
  type RemoteRepositoryTarget,
} from "./project-remote-repository-menu-item.js";
import { getProjectFileCreationMessages } from "@codexly/ui/core/project-file-creation-labels";
import {
  ProjectFileCreationMenuItems,
  useProjectFileCreationMenuFocus,
} from "@codexly/ui/core/project-file-creation-menu";
import type { ProjectFileSearchEntry, ProjectOpenApp, ProjectOpenAppId } from "@codexly/protocol";
import { AtSign, Copy, Download, Ellipsis, ExternalLink, FolderOpen } from "lucide-react";

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../../shared/components/core/dropdown-menu.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import { ProjectFileMutationDropdownMenuItems } from "@codexly/ui/core/project-file-mutation-menu-items";
import {
  copyProjectTargetText,
  getProjectOpenAppsForTarget,
  getProjectTargetName,
  type ProjectOpenContextMenuTarget,
} from "@codexly/frontend-core/project-open-menu-model";

type ProjectOpenDropdownMenuProps = Readonly<{
  remote?: RemoteRepositoryTarget | undefined;
  apps: readonly ProjectOpenApp[];
  download?: Readonly<{ name: string; url: string }>;
  isPending: boolean;
  onOpen: () => void;
  onCreateFile?: () => void;
  onCreateDirectory?: () => void;
  onDelete?: () => void;
  onOpenInNewWindow?: () => void;
  onReference: (reference: ProjectFileSearchEntry) => void;
  onRename?: () => void;
  onSelect: (appId: ProjectOpenAppId, path: string) => void;
  target: ProjectOpenContextMenuTarget;
}>;

export function ProjectOpenDropdownMenu({
  apps,
  remote,
  download,
  isPending,
  onOpen,
  onCreateFile,
  onCreateDirectory,
  onDelete,
  onOpenInNewWindow,
  onReference,
  onRename,
  onSelect,
  target,
}: ProjectOpenDropdownMenuProps) {
  const { t } = useTranslation("workbench");
  const targetLabel = t("openMenu.targetLabel", { path: target.path });

  return (
    <DropdownMenu
      modal={false}
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <Tooltip>
        <DropdownMenuTrigger asChild>
          <TooltipTrigger asChild>
            <Button
              aria-label={targetLabel}
              className="pointer-events-none size-5 shrink-0 touch-visible-action opacity-0 transition-opacity group-hover/file-tree-node:pointer-events-auto group-hover/file-tree-node:opacity-100 group-focus-within/file-tree-node:pointer-events-auto group-focus-within/file-tree-node:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100"
              size="embedded"
              type="button"
              variant="embedded"
            >
              <Ellipsis aria-hidden="true" className="size-3.5" />
            </Button>
          </TooltipTrigger>
        </DropdownMenuTrigger>
        <TooltipContent side="left">{t("openMenu.moreActions")}</TooltipContent>
      </Tooltip>
      <ProjectOpenDropdownMenuItems
        apps={apps}
        remote={remote}
        {...(download === undefined ? {} : { download })}
        isPending={isPending}
        {...(onCreateFile === undefined || onCreateDirectory === undefined
          ? {}
          : { onCreateFile, onCreateDirectory })}
        onReference={onReference}
        onSelect={onSelect}
        target={target}
        {...(onDelete === undefined || onRename === undefined ? {} : { onDelete, onRename })}
        {...(onOpenInNewWindow === undefined ? {} : { onOpenInNewWindow })}
      />
    </DropdownMenu>
  );
}

type ProjectOpenDropdownMenuItemsProps = Omit<ProjectOpenDropdownMenuProps, "onOpen">;

export function ProjectOpenDropdownMenuItems({
  apps,
  remote,
  download,
  isPending,
  onCreateFile,
  onCreateDirectory,
  onDelete,
  onOpenInNewWindow,
  onReference,
  onRename,
  onSelect,
  target,
}: ProjectOpenDropdownMenuItemsProps) {
  const creationFocus = useProjectFileCreationMenuFocus();
  const { t, i18n } = useTranslation("workbench");
  // 行尾入口复用右键菜单的目标过滤，目录不会暴露仅文件可用的系统默认应用。
  const targetApps = getProjectOpenAppsForTarget(apps, target.type);
  const targetLabel = t("openMenu.targetLabel", { path: target.path });
  const targetName = getProjectTargetName(target.path);
  const reference = target.reference;

  return (
    <DropdownMenuContent
      align="end"
      aria-label={targetLabel}
      onCloseAutoFocus={creationFocus.onCloseAutoFocus}
      className="w-52"
    >
      {target.type === "directory" &&
      onCreateFile !== undefined &&
      onCreateDirectory !== undefined ? (
        <ProjectFileCreationMenuItems
          variant="dropdown"
          disabled={isPending}
          labels={getProjectFileCreationMessages(i18n.resolvedLanguage, "")}
          onCreateFile={creationFocus.prepareCreation(onCreateFile)}
          onCreateDirectory={creationFocus.prepareCreation(onCreateDirectory)}
        />
      ) : null}
      <DropdownMenuItem
        onSelect={() => {
          copyProjectTargetText(targetName);
        }}
      >
        <Copy aria-hidden="true" className="size-4 text-muted-foreground" />
        <span>{t("openMenu.copyName")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => {
          copyProjectTargetText(target.relativePath);
        }}
      >
        <Copy aria-hidden="true" className="size-4 text-muted-foreground" />
        <span>{t("openMenu.copyRelativePath")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => {
          copyProjectTargetText(target.absolutePath);
        }}
      >
        <Copy aria-hidden="true" className="size-4 text-muted-foreground" />
        <span>{t("openMenu.copyAbsolutePath")}</span>
      </DropdownMenuItem>
      {targetApps.length === 0 ? null : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <FolderOpen aria-hidden="true" className="size-4 text-muted-foreground" />
            <span>{t("openMenu.open")}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {targetApps.map((app) => {
              const appName =
                app.kind === "system-default" ? t("openMenu.systemDefault") : app.name;
              return (
                <DropdownMenuItem
                  aria-label={appName}
                  disabled={isPending}
                  key={app.id}
                  onSelect={() => {
                    onSelect(app.id, target.path);
                  }}
                >
                  <ProjectOpenAppIcon app={app} className="text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{appName}</span>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {remote && <ProjectRemoteRepositoryMenuItem target={remote} variant="dropdown" />}
      {target.type === "file" && onOpenInNewWindow !== undefined ? (
        <DropdownMenuItem onSelect={onOpenInNewWindow}>
          <ExternalLink aria-hidden="true" className="size-4 text-muted-foreground" />
          <span>{t("openMenu.openInNewWindow")}</span>
        </DropdownMenuItem>
      ) : null}
      {target.type === "file" && download !== undefined ? (
        <DropdownMenuItem asChild>
          <a download={download.name} href={download.url}>
            <Download aria-hidden="true" className="size-4 text-muted-foreground" />
            <span>{t("openMenu.download")}</span>
          </a>
        </DropdownMenuItem>
      ) : null}
      {reference === undefined ? null : (
        <DropdownMenuItem
          onSelect={() => {
            onReference(reference);
          }}
        >
          <AtSign aria-hidden="true" className="size-4 text-muted-foreground" />
          <span>{t("openMenu.reference")}</span>
        </DropdownMenuItem>
      )}
      {onDelete === undefined || onRename === undefined ? null : (
        <ProjectFileMutationDropdownMenuItems
          deleteLabel={t("openMenu.delete")}
          renameLabel={t("openMenu.rename")}
          disabled={isPending}
          onDelete={onDelete}
          onRename={onRename}
        />
      )}
    </DropdownMenuContent>
  );
}
