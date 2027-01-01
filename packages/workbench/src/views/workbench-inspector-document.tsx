import { lazy, Suspense, useState } from "react";

import type { AgentFileChange } from "@codexly/ui/core/file-change";
import { FileDiffPanel } from "./file-diff-panel.js";
import type { InspectorDocument } from "@codexly/ui/core/workbench-inspector-documents";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import type { FileNavigationViewStorage } from "../file-navigation-view-preference.js";
import type { ProjectSourcePanelProps } from "./project-source-panel.js";
import type { GitCommitReviewClient } from "../project-git-file-diff.js";
import type { CodexlyClient } from "@codexly/client";

type InspectorClient = ProjectSourcePanelProps["client"] &
  GitCommitReviewClient &
  Pick<CodexlyClient, "getProjectGitStatus">;

const SourcePanel = lazy(async () => {
  const module = await import("./project-source-panel.js");
  return { default: module.ProjectSourcePanel };
});
const LazyFileReviewWorkspace = lazy(async () => {
  const module = await import("./file-review-dialog.js");
  return { default: module.FileReviewWorkspace };
});
const LazyGitCommitReview = lazy(async () => {
  const module = await import("./git-commit-review.js");
  return { default: module.GitCommitReview };
});

const LazyProjectGitDiff = lazy(async () => {
  const module = await import("./git-commit-review.js");
  return { default: module.ProjectGitDiff };
});

function ReviewDocument({
  client,
  projectId,
  rootPath,
  storage,
  document,
  onClose,
}: Readonly<{
  client: InspectorClient;
  projectId: string;
  rootPath: string;
  storage: FileNavigationViewStorage;
  document: Extract<InspectorDocument, { kind: "review" }>;
  onClose: () => void;
}>) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const git = document.changes[currentIndex]?.git;
  return (
    <Suspense fallback={null}>
      <LazyFileReviewWorkspace
        changes={document.changes}
        storage={storage}
        showStats={document.changes.every((change) => change.statsAvailable ?? change.diff !== "")}
        {...(git
          ? {
              renderContent: (change: AgentFileChange) => (
                <LazyProjectGitDiff
                  change={change}
                  git={git}
                  client={client}
                  projectId={projectId}
                  rootPath={rootPath}
                />
              ),
            }
          : {})}
        compact
        currentIndex={currentIndex}
        onClose={onClose}
        onCurrentIndexChange={setCurrentIndex}
        titleId={`review-${document.id}`}
      />
    </Suspense>
  );
}

export type WorkbenchInspectorDocumentProps = Readonly<{
  client: InspectorClient;
  document: InspectorDocument;
  taskId?: string | undefined;
  onClose: () => void;
  onOpenDiff: (change: AgentFileChange, rootPath?: string) => void;
  onOpenProjectFile?: ((path: string) => void) | undefined;
  projectId: string;
  rootPath?: string | undefined;
}>;

export function WorkbenchInspectorDocument({
  client,
  document,
  onClose,
  onOpenDiff,
  onOpenProjectFile,
  projectId,
  taskId,
  rootPath: selectedRootPath,
}: WorkbenchInspectorDocumentProps) {
  const storage = getDevicePreferenceStorage();
  const rootPath = document.rootPath ?? selectedRootPath;
  if (document.kind === "diff") {
    const { change } = document;
    return change.git ? (
      <Suspense fallback={null}>
        <LazyProjectGitDiff
          panel
          change={change}
          git={change.git}
          client={client}
          projectId={projectId}
          rootPath={rootPath ?? ""}
        />
      </Suspense>
    ) : (
      <FileDiffPanel change={change} />
    );
  }
  if (document.kind === "review")
    return (
      <ReviewDocument
        storage={storage}
        client={client}
        projectId={projectId}
        rootPath={rootPath ?? ""}
        document={document}
        onClose={onClose}
      />
    );
  if (document.kind === "commit")
    return (
      <Suspense fallback={null}>
        <LazyGitCommitReview
          storage={storage}
          client={client}
          commit={document.commit}
          onClose={onClose}
          projectId={projectId}
          rootPath={rootPath ?? ""}
          {...(document.repository === undefined ? {} : { repository: document.repository })}
        />
      </Suspense>
    );
  const change = document.change;
  return (
    <Suspense fallback={null}>
      <SourcePanel
        client={client}
        onClose={onClose}
        onOpenProjectFile={onOpenProjectFile}
        taskId={document.taskId ?? (document.projectId === undefined ? taskId : undefined)}
        onOpenDiff={
          change === undefined
            ? undefined
            : () => {
                onOpenDiff(change, rootPath);
              }
        }
        previewKind={document.kind}
        projectId={document.projectId ?? projectId}
        reference={document.reference}
        rootPath={rootPath}
      />
    </Suspense>
  );
}
