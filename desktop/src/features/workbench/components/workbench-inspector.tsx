import type { InspectorTask } from "@codexly/frontend-core/task-view-selectors";
import { AcpTurnOutcome } from "@codexly/ui/core/acp-turn-outcome";
import { AcpBackgroundSection } from "@codexly/ui/core/acp-activity";
import type { AcpBackgroundTarget } from "@codexly/protocol";
import { isRootGitProject } from "@codexly/frontend-core/project-git-availability";
import type {
  AgentSkill,
  AgentTaskSnapshot,
  ProjectFileSearchEntry,
  ProjectGitStatus,
  ProjectOpenApp,
  ProjectOpenAppId,
  ProjectGitCommit,
} from "@/protocol/index.js";
import { RefreshCw } from "lucide-react";
import { lazy, Suspense, useMemo } from "react";
import { Tabs } from "radix-ui";

import { i18n, useTranslation } from "../../../i18n/i18n.js";
import type { AgentFileChange } from "../../diff/file-change.js";
import type { TaskStore } from "@codexly/client/runtime/task-store";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import type { SubagentContextEntry, SubagentSelection } from "./subagent.js";
import {
  SubagentSection,
} from "./workbench-inspector-sections.js";
import { PlanSection } from "./workbench-inspector-plan.js";
import { deriveInspectorGitChangeState } from "@codexly/ui/core/inspector-git-status";
import { InspectorGitChangesSection } from "./workbench-inspector-git-changes.js";
import { GoalSection } from "./workbench-inspector-goal.js";
import {
  WorkbenchInspectorHeader,
  type WorkbenchInspectorTab,
} from "./workbench-inspector-tabs.js";
import { nativeClient, type NativeWorkbenchClient } from "../../projects/project-queries.js";
import { WorkbenchProjectFileTree } from "./workbench-project-file-tree.js";
import { WorkbenchInspectorDocument } from "./workbench-inspector-document.js";
import { documentTabId, type InspectorDocument } from "@codexly/ui/core/workbench-inspector-documents";
import {
  deriveWorkbenchInspectorActivation,
  getAvailableWorkbenchInspectorTabs,
} from "../workbench-inspector-activation.js";

const emptyExpandedFileTreePaths = new Set<string>();
const emptyFileChangesByPath = new Map<string, AgentFileChange>();

// 次级 Git 面板只在用户首次选择对应标签时下载和执行。
const LazyGitHistoryPanel = lazy(async () => {
  const module = await import("./git-history-panel.js");
  return { default: module.GitHistoryPanel };
});
const LazyWorkbenchInspectorChanges = lazy(async () => {
  const module = await import("./workbench-inspector-changes.js");
  return { default: module.WorkbenchInspectorChanges };
});
const LazyWarningNoticesSection = lazy(async () => {
  const module = await import("./workbench-inspector-warnings.js");
  return { default: module.StoreWarningNoticesSection };
});
const LazyInspectorSources = lazy(async () => {
  const module = await import("./workbench-inspector-sources.js");
  return { default: module.InspectorSources };
});
type WorkbenchInspectorProps = Readonly<{
  onCancelAcpBackground?: (target: AcpBackgroundTarget) => Promise<unknown>;
  contextOnly?: boolean;
  expandedFileTreePaths?: Set<string>;
  documents?: readonly InspectorDocument[];
  loadProjectFileDiff?: (change: AgentFileChange) => Promise<AgentFileChange>;
  gitStatus?: ProjectGitStatus;
  gitStatusDetails?: ProjectGitStatus | undefined;
  gitStatusDetailsError?: Error | null;
  gitStatusDetailsPending?: boolean;
  gitStatusError?: Error | null;
  gitStatusPending?: boolean;
  gitStatusRefreshing?: boolean;
  gitClient?: NativeWorkbenchClient;
  onFileTreeExpandedChange?: (expandedPaths: Set<string>) => void;
  onClearGoal?: () => Promise<void>;
  onGoalStatusChange?: (status: "active" | "paused") => Promise<void>;
  onOpenFileDiff?: (change: AgentFileChange) => void;
  onReviewFileChanges?: (changes: readonly AgentFileChange[]) => void;
  onOpenTaskAttachment?: (attachmentId: string) => void;
  onOpenProjectPath?: (appId: ProjectOpenAppId, path?: string) => void;
  onOpenProjectFile?: (path: string) => void;
  onReferenceProjectPath?: (entry: ProjectFileSearchEntry) => void;
  onOpenSubagent?: (selection: SubagentSelection) => void;
  onRefreshGitStatus?: () => void;
  onRefreshProject?: () => unknown;
  onCommitChanges?: () => void;
  onClose?: () => void;
  onCloseDocument?: (id: string) => void;
  onOpenLoadedDiff?: (change: AgentFileChange) => void;
  onOpenCommit?: (commit: ProjectGitCommit, repository?: string) => void;
  onTabChange?: (tab: WorkbenchInspectorTab) => void;
  projectName: string;
  projectId?: string;
  projectOpenApps?: readonly ProjectOpenApp[];
  projectOpenPending?: boolean;
  projectPath: string;
  projectRootId: string;
  sourceRootPath?: string;
  projectRefreshing?: boolean;
  skills?: readonly AgentSkill[];
  subagents?: readonly SubagentContextEntry[];
  tab?: WorkbenchInspectorTab;
  task?: Pick<AgentTaskSnapshot, "turns"> &
    Partial<Pick<InspectorTask, "goal" | "plan" | "contextUsage" | "goalActions">>;
  taskId?: string;
  taskStore?: TaskStore;
}>;

export type { WorkbenchInspectorTab } from "./workbench-inspector-tabs.js";

export function WorkbenchInspector({
  onCancelAcpBackground,
  contextOnly = false,
  expandedFileTreePaths = emptyExpandedFileTreePaths,
  documents = [],
  loadProjectFileDiff,
  gitStatus,
  gitStatusDetails,
  gitStatusDetailsError = null,
  gitStatusDetailsPending = false,
  gitStatusError = null,
  gitStatusPending = false,
  gitStatusRefreshing = false,
  gitClient,
  onFileTreeExpandedChange = () => undefined,
  onClearGoal = () => Promise.resolve(),
  onGoalStatusChange = () => Promise.resolve(),
  onOpenFileDiff = () => undefined,
  onReviewFileChanges = () => undefined,
  onOpenTaskAttachment = () => undefined,
  onOpenProjectPath = () => undefined,
  onOpenProjectFile = () => undefined,
  onReferenceProjectPath = () => undefined,
  onOpenSubagent = () => undefined,
  onRefreshGitStatus = () => undefined,
  onRefreshProject = () => undefined,
  onCommitChanges = () => undefined,
  onClose,
  onCloseDocument = () => undefined,
  onOpenLoadedDiff = () => undefined,
  onOpenCommit = () => undefined,
  onTabChange = () => undefined,
  projectId,
  projectName,
  projectOpenApps = [],
  projectOpenPending = false,
  projectPath,
  projectRootId,
  sourceRootPath,
  projectRefreshing = false,
  skills = [],
  subagents = [],
  tab = "project",
  task,
  taskId,
  taskStore,
}: WorkbenchInspectorProps) {
  useTranslation("conversation");
  const staticTabs = getAvailableWorkbenchInspectorTabs(taskId, gitStatus, { contextOnly });
  const availableTabs = [...staticTabs, ...documents.map((document) => documentTabId(document.id))];
  const selectedDocument = documents.find((document) => documentTabId(document.id) === tab);
  const { activeTab } = deriveWorkbenchInspectorActivation({
    contextOnly,
    fileOpen: selectedDocument !== undefined,
    gitStatus,
    inspectorOpen: true,
    requestedTab: tab,
    taskId,
  });
  const isGitProject = isRootGitProject(gitStatus);
  const { changeStats, displayChanges, fileChangesByPath } = useMemo(
    () =>
      isGitProject && activeTab === "project"
        ? deriveInspectorGitChangeState(gitStatus, gitStatusDetails)
        : {
            changeStats: undefined,
            displayChanges: [],
            fileChangesByPath: emptyFileChangesByPath,
          },
    [activeTab, gitStatus, gitStatusDetails, isGitProject],
  );
  const projectRootName = projectPath.split(/[\\/]/u).filter(Boolean).at(-1) ?? projectName;
  const contextContent = (
    <div
      className="h-full space-y-4 overflow-y-auto p-3"
      key={`${projectId ?? projectName}:${taskId ?? "draft"}:context`}
    >
      {taskStore && projectId && taskId ? (
        <AcpTurnOutcome source={taskStore} projectId={projectId} taskId={taskId} language={i18n.language} />
      ) : null}
      {taskStore && projectId && taskId ? (
        <AcpBackgroundSection key={`${projectId}:${taskId}`}
          source={taskStore} projectId={projectId} taskId={taskId} language={i18n.language}
          {...(onCancelAcpBackground ? { onCancel: onCancelAcpBackground } : {})} />
      ) : null}
      {task?.goal === null || task?.goal === undefined ? null : (
        <GoalSection goal={task.goal} actions={task.goalActions} onClear={onClearGoal} onStatusChange={onGoalStatusChange} />
      )}
      {taskStore === undefined ? null : (
        <Suspense fallback={null}>
          <LazyWarningNoticesSection store={taskStore} />
        </Suspense>
      )}
      {subagents.length > 0 ? (
        <SubagentSection onOpenSubagent={onOpenSubagent} subagents={subagents} />
      ) : null}
      <Suspense fallback={null}>
        <LazyInspectorSources
          onOpenAttachment={onOpenTaskAttachment}
          {...(projectId === undefined ? {} : { projectId })}
          skills={skills}
          {...(taskId === undefined ? {} : { taskId })}
          turns={task?.turns ?? []}
        />
      </Suspense>
      {task?.plan === null || task?.plan === undefined ? null : <PlanSection plan={task.plan} />}
      <p className="hidden min-h-full place-items-center px-4 text-center text-body-small text-muted-foreground only:grid">
        {i18n.t("inspector.emptyContext", { ns: "conversation" })}
      </p>
    </div>
  );
  return (
    <Tabs.Root
      asChild
      activationMode="manual"
      onValueChange={(value) => {
        onTabChange(value as WorkbenchInspectorTab);
      }}
      value={activeTab}
    >
      <aside
        aria-label={i18n.t("inspector.title", { ns: "conversation" })}
        className="workbench-inspector relative z-30 flex min-h-0 flex-col bg-panel shadow-divider-reverse"
      >
        <WorkbenchInspectorHeader
          activeTab={activeTab}
          availableTabs={availableTabs}
          documents={documents}
          onCloseDocument={onCloseDocument}
          onClose={onClose}
          onTabChange={onTabChange}
        />

        <Tabs.Content asChild value={activeTab}>
          <div className="min-h-0 flex-1 overflow-hidden">
            {selectedDocument !== undefined ? (
              <WorkbenchInspectorDocument
                client={gitClient ?? nativeClient}
                document={selectedDocument}
                onOpenProjectFile={onOpenProjectFile}
                {...(loadProjectFileDiff === undefined ? {} : { loadDiff: loadProjectFileDiff })}
                onClose={() => {
                  onCloseDocument(selectedDocument.id);
                }}
                onOpenDiff={onOpenLoadedDiff}
                projectId={projectId ?? projectName}
                {...(sourceRootPath === undefined ? {} : { rootPath: sourceRootPath })}
                {...(taskId === undefined ? {} : { taskId })}
              />
            ) : activeTab === "project" ? (
              <div className="flex h-full min-h-0 flex-col">
                {isGitProject && displayChanges.length > 0 ? (
                  <div className="shrink-0 px-2.5 py-0.5">
                    <InspectorGitChangesSection
                      changeCount={displayChanges.length}
                      changeStats={changeStats}
                      onCommitChanges={onCommitChanges}
                      onReviewChanges={() => onReviewFileChanges(displayChanges)}
                    />
                  </div>
                ) : null}
                <div className="flex min-h-0 flex-1 flex-col">
                  {isGitProject && gitStatusError !== null ? (
                    <div className="inspector-banner-error mx-2.5 mt-2 mb-1 flex items-center gap-2 rounded-control px-2.5 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-label text-diff-removed">
                          {i18n.t("inspector.gitChangesRetrying", { ns: "conversation" })}
                        </p>
                      </div>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            aria-label={i18n.t("inspector.refreshGit", { ns: "conversation" })}
                            disabled={gitStatusRefreshing}
                            onClick={onRefreshGitStatus}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <RefreshCw
                              aria-hidden="true"
                              className={`size-3.5 ${gitStatusRefreshing ? "animate-spin" : ""}`}
                            />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>
                          {i18n.t("inspector.refreshGit", { ns: "conversation" })}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  ) : isGitProject && gitStatusPending ? (
                    <p className="mb-2 px-4 text-caption text-muted-foreground">
                      {i18n.t("inspector.gitLoading", { ns: "conversation" })}
                    </p>
                  ) : null}
                  <div className="min-h-0 flex-1 px-2.5 pb-2.5">
                    <WorkbenchProjectFileTree
                      client={gitClient ?? nativeClient}
                      expandedPaths={expandedFileTreePaths}
                      fileChangesByPath={fileChangesByPath}
                      key={`${projectId ?? projectName}:${projectPath}`}
                      onExpandedPathsChange={onFileTreeExpandedChange}
                      onOpenProjectFile={onOpenProjectFile}
                      onOpenProjectPath={onOpenProjectPath}
                      onReferenceProjectPath={onReferenceProjectPath}
                      onRefreshProject={onRefreshProject}
                      projectId={projectId ?? projectName}
                      projectName={projectRootName}
                      projectOpenApps={projectOpenApps}
                      projectOpenPending={projectOpenPending}
                      projectPath={projectPath}
                      projectRootId={projectRootId}
                      projectRefreshing={projectRefreshing}
                    />
                  </div>
                </div>
              </div>
            ) : activeTab === "changes" ? (
              <Suspense fallback={null}>
                <LazyWorkbenchInspectorChanges
                  client={gitClient}
                  detailsError={gitStatusDetailsError}
                  detailsPending={gitStatusDetailsPending}
                  detailsStatus={gitStatusDetails}
                  gitStatus={gitStatus}
                  gitStatusError={gitStatusError}
                  onOpenFileDiff={onOpenFileDiff}
                  onOpenHistory={() => {
                    onTabChange("history");
                  }}
                  projectId={projectId}
                  rootPath={projectPath}
                />
              </Suspense>
            ) : activeTab === "history" && projectId !== undefined ? (
              <Suspense fallback={null}>
                <LazyGitHistoryPanel
                  {...(gitClient === undefined ? {} : { client: gitClient })}
                  onOpenCommit={onOpenCommit}
                  projectId={projectId}
                  rootPath={projectPath}
                />
              </Suspense>
            ) : (
              contextContent
            )}
          </div>
        </Tabs.Content>
      </aside>
    </Tabs.Root>
  );
}
