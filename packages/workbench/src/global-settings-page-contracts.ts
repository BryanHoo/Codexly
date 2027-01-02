import type { ReactNode } from "react";
import type { ApplicationInfo } from "./app-update-query-options.js";
import type { DiagnosticsExport } from "./views/global-settings-about.js";
import type { ApplicationPreferences } from "@codexly/protocol/application-preferences";
import type { AcpAuthClient } from "@codexly/ui/core/acp-auth-settings";
import type {
  AccessMode,
  AgentGlobalSettings,
  AgentModel,
  AppUpdateInstallProgress,
  AutomaticUpdate,
  AppUpdateProgress,
  ProjectOpenApp,
} from "@codexly/protocol";

import type { SettingsSectionId } from "./views/global-settings-fields.js";

export type SettingsAccessMode = AccessMode | "desktop" | "proxy";

export type GlobalSettingsPageProps<
  T extends AgentGlobalSettings | ApplicationPreferences = AgentGlobalSettings,
> = Readonly<{
  agentRuntime?: "pending" | "legacy" | "acp";
  accessMode?: SettingsAccessMode;
  client: SettingsClient;
  appInfo?: ApplicationInfo;
  systemSettings?: ReactNode;
  onAutomaticUpdate?: (mode: AutomaticUpdate) => Promise<void>;
  onExportDiagnostics: () => Promise<DiagnosticsExport>;
  appInfoError?: Error | null;
  appUpdateProgress?: AppUpdateProgress;
  apps: readonly ProjectOpenApp[];
  error: Error | null;
  initialSection?: SettingsSectionId;
  isAppInfoPending?: boolean;
  isAppUpdatePending?: boolean;
  isPending: boolean;
  models: readonly AgentModel[];
  onClose: () => void;
  onLogoutAccess?: () => Promise<void>;
  onRetry: () => unknown;
  onRetryAppInfo?: () => unknown;
  onSave: (settings: T, baseline?: T, idempotencyKey?: string) => Promise<void>;
  onUpdate?: (
    version: string,
    onProgress: (progress: AppUpdateInstallProgress) => void,
  ) => Promise<void>;
  settings?: T;
}>;
import type { CodexlyClient } from "@codexly/client";
export type SettingsClient = Pick<CodexlyClient, "getAcpDefaults" | "setAcpDefaultConfig"> &
  Partial<
    AcpAuthClient &
      Pick<
        CodexlyClient,
        "getEngineProfile" | "getAgentInstructionsTargets" | "saveAgentInstructions"
      >
  >;
