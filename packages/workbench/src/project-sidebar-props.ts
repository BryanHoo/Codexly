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
  // 搜索结果进入侧栏时使用带服务器信息的项目路由 ID。
  onOpenFile: (file: SearchFile, kind: "image" | "source" | "pdf") => void;
  projectId?: string;
  taskId?: string;
}>;
