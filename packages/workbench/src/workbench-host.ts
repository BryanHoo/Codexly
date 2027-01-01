import type { ComponentType, ReactNode } from "react";
import type { AutomaticUpdate, WorkbenchPetSettings } from "@codexly/protocol";
import type { ApplicationInfo, NativeUpdater } from "./app-update-query-options.js";
import type { ProjectSidebarProps } from "./project-sidebar-props.js";
import type { WorkbenchComposerProps } from "./workbench-composer-contracts.js";
import type { CodexlyClient } from "@codexly/client";
import type { DiagnosticsExport } from "./views/global-settings-about.js";

export interface MainProps {
  children: ReactNode;
  enabled: boolean;
  label: string;
  projectId: string;
  rootId: string | undefined;
  rootPath: string;
  taskId: string | undefined;
}

// 只在工作台入口绑定宿主能力。所有任务和草稿（包括分屏、计划）共用控制器和组件树。
export interface WorkbenchHost {
  exportDiagnostics: (client: CodexlyClient, info?: ApplicationInfo) => Promise<DiagnosticsExport>;
  Pet: ComponentType<{ settings: WorkbenchPetSettings | undefined }>;
  Composer: ComponentType<WorkbenchComposerProps>;
  native?: {
    Main: ComponentType<MainProps>;
    SystemSettings: ComponentType;
    setAutomaticUpdate: (mode: AutomaticUpdate) => Promise<void>;
    updater: NativeUpdater;
    saveConversation: NonNullable<ProjectSidebarProps["saveConversationExport"]>;
  };
}
