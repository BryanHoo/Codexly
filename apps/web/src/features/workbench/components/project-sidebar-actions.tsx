import type { ReactNode } from "react";
import {
  keyboardShortcutChinese,
  keyboardShortcutEnglish,
} from "@codexly/frontend-core/keyboard-shortcut-labels";
import { SidebarFooter } from "@codexly/ui/core/sidebar-footer";
import { translateSidebarFooterLabels } from "@codexly/frontend-core/sidebar-footer-labels";
import type { AgentEventConnectionState } from "@codexly/client";
import type { AppInfoResponse, Project } from "@codexly/protocol";
import {
  Archive,
  Ellipsis,
  LoaderCircle,
  Pencil,
  Plus,
  FolderOpen,
  FolderPlus,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";

import { lazy, Suspense, useState } from "react";

import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../shared/components/core/dropdown-menu.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import { getProjectSidebarConnectionStatus } from "./project-sidebar-state.js";

const AppUpdateDialog = lazy(() =>
  import("@codexly/ui/core/app-update-dialog").then((module) => ({
    default: module.AppUpdateDialog,
  })),
);

// 帮助面板仅在首次打开时加载，避免增加工作台首屏开销。
const KeyboardShortcutsDialog = lazy(() =>
  import("@codexly/ui/core/keyboard-shortcuts-dialog").then((module) => ({
    default: module.KeyboardShortcutsDialog,
  })),
);

export type SidebarSettingsSection = "about" | "appearance" | "acp";

export function ProjectPickerButton({
  disabled,
  onOpen,
}: Readonly<{ disabled: boolean; onOpen: (mode: "existing" | "create") => void }>) {
  const { t } = useTranslation("workbench");
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={t("sidebar.addProject")}
              className="text-muted-foreground hover:text-foreground"
              disabled={disabled}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <Plus aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t("sidebar.addProject")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem
          onSelect={() => {
            onOpen("existing");
          }}
        >
          <FolderOpen aria-hidden="true" className="size-3.5" />
          {t("newProject.existing")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            onOpen("create");
          }}
        >
          <FolderPlus aria-hidden="true" className="size-3.5" />
          {t("newProject.title")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ProjectActionsProps = Readonly<{
  isPending: boolean;
  onOpenArchived: (project: Project) => void;
  onRemove: (project: Project) => void;
  onRename: (project: Project) => void;
  onRelink: (project: Project) => void;
  project: Project;
}>;

export function ProjectActions({
  isPending,
  onOpenArchived,
  onRemove,
  onRename,
  onRelink,
  project,
}: ProjectActionsProps) {
  const { t } = useTranslation("workbench");

  return (
    <div className="relative shrink-0">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label={t("sidebar.openProjectActions", { project: project.name })}
            className="project-hover-action grid size-7 place-items-center rounded-control text-muted-foreground opacity-0 transition-[color,background-color,opacity] hover:bg-control-hover hover:text-foreground focus-visible:opacity-100 focus-visible:shadow-focus group-hover/project:opacity-100 data-[state=open]:opacity-100"
            disabled={isPending}
            id={`project-actions-${project.id}`}
            type="button"
          >
            <Ellipsis className="size-3.5" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <ProjectActionMenu
          isPending={isPending}
          onOpenArchived={() => {
            onOpenArchived(project);
          }}
          onRemove={() => {
            onRemove(project);
          }}
          onRelink={() => {
            onRelink(project);
          }}
          onRename={() => {
            onRename(project);
          }}
          project={project}
        />
      </DropdownMenu>
    </div>
  );
}

type ProjectActionMenuProps = Readonly<{
  isPending: boolean;
  onOpenArchived: () => void;
  onRemove: () => void;
  onRename: () => void;
  onRelink: () => void;
  project: Project;
}>;

const projectActionClassName = "h-8 w-full text-left text-foreground";

export function ProjectActionMenu({
  isPending,
  onOpenArchived,
  onRemove,
  onRename,
  onRelink,
  project,
}: ProjectActionMenuProps) {
  const { t } = useTranslation("workbench");
  return (
    <DropdownMenuContent
      align="start"
      aria-label={t("sidebar.projectActions", { project: project.name })}
      aria-labelledby={undefined}
      className="w-44"
    >
      <DropdownMenuItem className={projectActionClassName} disabled={isPending} onSelect={onRename}>
        <Pencil className="size-3.5" aria-hidden="true" />
        {t("sidebar.rename")}
      </DropdownMenuItem>
      <DropdownMenuItem className={projectActionClassName} disabled={isPending} onSelect={onRelink}>
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {t("newProject.relinkMenu")}
      </DropdownMenuItem>
      <DropdownMenuItem
        className={projectActionClassName}
        disabled={isPending}
        onSelect={onOpenArchived}
      >
        <Archive className="size-3.5" aria-hidden="true" />
        {t("sidebar.archived")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className={`${projectActionClassName} text-danger`}
        disabled={isPending}
        onSelect={onRemove}
      >
        <Trash2 className="size-3.5" aria-hidden="true" />
        {t("sidebar.remove")}
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

export function SidebarSettingsButton({
  appInfo,
  isUpdatePending,
  onUpdate,
  updatePercentage,
  connectionState,
  onOpen,
  children,
}: Readonly<{
  children?: ReactNode;
  appInfo?: AppInfoResponse;
  isUpdatePending?: boolean;
  onUpdate: (version: string) => Promise<void>;
  updatePercentage?: number;
  connectionState: AgentEventConnectionState;
  onOpen: (section: SidebarSettingsSection) => void;
}>) {
  const { t, i18n: translationInstance } = useTranslation("workbench");
  const locale = translationInstance.resolvedLanguage ?? "zh-CN";
  const { t: settingsT } = useTranslation("settings");
  // 打开时固定本次展示的版本与日志，安装回执刷新缓存不会中断弹窗。
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsLoaded, setShortcutsLoaded] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppInfoResponse | null>(null);
  const connectionStatus = getProjectSidebarConnectionStatus(connectionState);
  const connectionStatusLabel = t(connectionStatus.labelKey);
  const appVersion = appInfo?.appVersion ?? "…";
  const updateAvailable = appInfo?.updateAvailable === true;
  return (
    <>
      <SidebarFooter
        labels={translateSidebarFooterLabels((key) =>
          t(`sidebarFooter.${key}`, { version: appVersion }),
        )}
        version={appVersion}
        updateAvailable={updateAvailable}
        onShortcuts={() => {
          setShortcutsLoaded(true);
          setShortcutsOpen(true);
        }}
        onSettings={() => {
          onOpen("appearance");
        }}
        onAbout={() => {
          onOpen("about");
        }}
        onUpdate={() => {
          if (appInfo?.latestVersion) setUpdateInfo(appInfo);
        }}
        status={t("sidebarFooter.connectionStatus", { status: connectionStatusLabel })}
      >
        {children}
      </SidebarFooter>
      {shortcutsLoaded ? (
        <Suspense fallback={null}>
          <KeyboardShortcutsDialog
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            platform="web"
            labels={locale.startsWith("en") ? keyboardShortcutEnglish : keyboardShortcutChinese}
          />
        </Suspense>
      ) : null}
      {updateInfo?.latestVersion ? (
        <Suspense fallback={null}>
          <AppUpdateDialog
            modal={false}
            {...(isUpdatePending === undefined ? {} : { isPending: isUpdatePending })}
            {...(updatePercentage === undefined ? {} : { percentage: updatePercentage })}
            labels={{
              title: settingsT("about.releaseNotesTitle", { version: updateInfo.latestVersion }),
              close: settingsT("actions.closeReleaseNotes"),
              update: settingsT("about.updateNow"),
              updating: settingsT("about.updating"),
              completed: settingsT("about.restartRequired"),
              failed: settingsT("errors.update"),
              progress: settingsT("about.updateProgress"),
            }}
            onClose={() => {
              setUpdateInfo(null);
            }}
            onUpdate={async () => {
              const version = updateInfo.latestVersion;
              if (version === null) return;
              await onUpdate(version);
            }}
          >
            {updateInfo.releaseNotes === null ? (
              <p className="text-body-small text-muted-foreground">
                {settingsT("about.releaseNotesUnavailable")}
              </p>
            ) : (
              <LazyMessageResponse className="text-body-small" mode="static">
                {updateInfo.releaseNotes}
              </LazyMessageResponse>
            )}
          </AppUpdateDialog>
        </Suspense>
      ) : null}
    </>
  );
}

export function ProjectSidebarConnectionIcon({
  connectionState,
}: Readonly<{ connectionState: AgentEventConnectionState }>) {
  if (connectionState === "connected") {
    return <Wifi className="size-3" aria-hidden="true" />;
  }
  if (connectionState === "closed") {
    return <WifiOff className="size-3" aria-hidden="true" />;
  }
  return (
    <span className="inline-flex animate-spin" aria-hidden="true">
      <LoaderCircle className="size-3" />
    </span>
  );
}
