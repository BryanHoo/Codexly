import type { AgentEventConnectionState } from "@codexly/client";

import type { SearchFile } from "./search-files.js";
import type { SidebarSettingsSection } from "./views/project-sidebar-actions.js";

export type ProjectSidebarProps = Readonly<{
  saveConversationExport?: (file: {
    fileName: string;
    connectionId?: string;
    projectId: string;
    taskId: string;
  }) => Promise<string | null>;
  onPanelShortcut?: (panel: "inspector" | "sidebar") => void;
  connectionState: AgentEventConnectionState;
  onClose: () => void;
  onOpenSettings: (section: SidebarSettingsSection) => void;
  onOpenFile: (file: SearchFile, kind: "image" | "source" | "pdf") => void;
  projectId?: string;
  taskId?: string;
}>;
