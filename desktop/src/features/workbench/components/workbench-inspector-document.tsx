import { lazy, Suspense, useState } from "react";

import type { AgentFileChange } from "../../diff/file-change.js";
import { AsyncFileDiff } from "../../diff/async-file-diff.js";
import { FileDiffPanel } from "../../diff/file-diff-panel.js";
import type { NativeWorkbenchClient } from "../../projects/project-queries.js";
import { notifyActionError } from "@codexly/workbench/action-notifications";
import type { InspectorDocument } from "@codexly/ui/core/workbench-inspector-documents";

const LazyProjectSourcePanel = lazy(async () => {
  const module = await import("./project-source-panel.js");
  return { default: module.ProjectSourcePanel };
});
const LazyFileReviewWorkspace = lazy(async () => {
  const module = await import("../../diff/file-review-dialog.js");
  return { default: module.FileReviewWorkspace };
});
const LazyGitCommitReview = lazy(async () => {
  const module = await import("./git-commit-review.js");
  return { default: module.GitCommitReview };
});

function ReviewDocument({
  document,
  loadDiff,
  onClose,
}: Readonly<{
  document: Extract<InspectorDocument, { kind: "review" }>;
  loadDiff?: ((change: AgentFileChange) => Promise<AgentFileChange>) | undefined;
  onClose: () => void;
}>) {
  const [currentIndex, setCurrentIndex] = useState(0);
  return (
    <Suspense fallback={null}>
      <LazyFileReviewWorkspace
        changes={document.changes}
        compact
        currentIndex={currentIndex}
        onClose={onClose}
        onCurrentIndexChange={setCurrentIndex}
        titleId={`review-${document.id}`}
        {...(loadDiff === undefined
          ? {}
          : {
              showStats: document.changes.every(
                (change) => change.statsAvailable || change.diff !== "",
              ),
              renderContent: (change: AgentFileChange) => (
                <AsyncFileDiff change={change} loadDiff={loadDiff} />
              ),
            })}
      />
    </Suspense>
  );
}

function SourceDocument({
  client,
  document,
  loadDiff,
  onClose,
  onOpenDiff,
  onOpenProjectFile,
  projectId,
  rootPath,
  taskId,
}: Readonly<{
  client: NativeWorkbenchClient;
  document: Extract<InspectorDocument, { kind: "source" | "image" | "pdf" }>;
  loadDiff?: ((change: AgentFileChange) => Promise<AgentFileChange>) | undefined;
  onClose: () => void;
  onOpenDiff: (change: AgentFileChange) => void;
  onOpenProjectFile?: ((path: string) => void) | undefined;
  projectId: string;
  rootPath?: string | undefined;
  taskId?: string | undefined;
}>) {
  const change = document.change;
  return (
    <Suspense fallback={null}>
      <LazyProjectSourcePanel
        client={client}
        onOpenProjectFile={onOpenProjectFile}
        onClose={onClose}
        onOpenDiff={
          change === undefined
            ? undefined
            : () => {
                if (!loadDiff) onOpenDiff(change);
                else void loadDiff(change).then(onOpenDiff).catch(notifyActionError);
              }
        }
        previewKind={document.kind}
        projectId={document.projectId ?? projectId}
        reference={document.reference}
        rootPath={rootPath}
        taskId={document.taskId ?? (document.projectId === undefined ? taskId : undefined)}
      />
    </Suspense>
  );
}

export function WorkbenchInspectorDocument(
  props: Readonly<{
    client: NativeWorkbenchClient;
    document: InspectorDocument;
    loadDiff?: ((change: AgentFileChange) => Promise<AgentFileChange>) | undefined;
    onClose: () => void;
    onOpenDiff: (change: AgentFileChange) => void;
    onOpenProjectFile?: ((path: string) => void) | undefined;
    projectId: string;
    rootPath?: string | undefined;
    taskId?: string | undefined;
  }>,
) {
  const { client, document, loadDiff, onClose, projectId, rootPath: selectedRootPath } = props;
  const rootPath = document.rootPath ?? selectedRootPath;
  if (document.kind === "diff") return <FileDiffPanel change={document.change} />;
  if (document.kind === "review")
    return <ReviewDocument document={document} loadDiff={loadDiff} onClose={onClose} />;
  if (document.kind === "commit")
    return (
      <Suspense fallback={null}>
        <LazyGitCommitReview
          client={client}
          commit={document.commit}
          onClose={onClose}
          projectId={projectId}
          rootPath={rootPath ?? ""}
          {...(document.repository === undefined ? {} : { repository: document.repository })}
        />
      </Suspense>
    );
  return <SourceDocument {...props} document={document} rootPath={rootPath} />;
}
