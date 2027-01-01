import type { AgentEventConnectionState } from "@codexly/client";

import type { SearchFile } from "./search-files.js";
import type {
  SidebarSettingsSection,
  SidebarAppInfo,
  SidebarUpdate,
} from "./views/project-sidebar-actions.js";

export type ProjectSidebarProps = Readonly<{
  appInfo?: SidebarAppInfo;
  appUpdate: SidebarUpdate;
  saveConversationExport?: (file: {
    fileName: string;
    projectId: string;
    taskId: string;
  }) => Promise<string | null>;
  onPanelShortcut?: (panel: "inspector" | "search" | "sidebar") => void;
  connectionState: AgentEventConnectionState;
  onClose: () => void;
  onOpenSettings: (section: SidebarSettingsSection) => void;
  onOpenFile: (file: SearchFile, kind: "image" | "source" | "pdf") => void;
  projectId?: string;
  taskId?: string;
}>;
