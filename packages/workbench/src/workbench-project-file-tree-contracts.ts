import type { ProjectFileSearchEntry, ProjectOpenApp, ProjectOpenAppId } from "@codexly/protocol";

import type { AgentFileChange } from "@codexly/ui/core/file-change";
import type { CodexlyFileTreeClient } from "./project-query-contracts.js";

export type WorkbenchProjectFileTreeProps = Readonly<{
  client: CodexlyFileTreeClient;
  expandedPaths: ReadonlySet<string>;
  fileChangesByPath: ReadonlyMap<string, AgentFileChange>;
  onExpandedPathsChange: (paths: Set<string>) => void;
  onOpenProjectFile: (path: string, change?: AgentFileChange) => void;
  onOpenProjectPath: (appId: ProjectOpenAppId, path?: string) => void;
  onReferenceProjectPath: (entry: ProjectFileSearchEntry) => void;
  onRefreshProject: () => unknown;
  projectId: string;
  projectName: string;
  projectRootId: string;
  projectOpenApps: readonly ProjectOpenApp[];
  projectOpenPending: boolean;
  projectPath: string;
  projectRefreshing?: boolean;
}>;
