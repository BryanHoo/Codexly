import { lazy, Suspense, useState } from "react";

import type { AgentFileChange } from "../../diff/file-change.js";
import { FileDiffPanel } from "../../diff/file-diff-panel.js";
import type { CodexlyWorkbenchClient } from "../../projects/project-queries.js";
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

const LazyProjectGitDiff = lazy(async () => {
  const module = await import("./git-commit-review.js");
  return { default: module.ProjectGitDiff };
});

function ReviewDocument({
  client,
  projectId,
  rootPath,
  document,
  onClose,
}: Readonly<{
  client: CodexlyWorkbenchClient;
  projectId: string;
  rootPath: string;
  document: Extract<InspectorDocument, { kind: "review" }>;
  onClose: () => void;
}>) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const git = document.changes[currentIndex]?.git;
  return (
    <Suspense fallback={null}>
      <LazyFileReviewWorkspace
        changes={document.changes}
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

export function WorkbenchInspectorDocument(
  props: Readonly<{
    client: CodexlyWorkbenchClient;
    document: InspectorDocument;
    taskId?: string | undefined;
    onClose: () => void;
    onOpenDiff: (change: AgentFileChange) => void;
    onOpenProjectFile?: ((path: string) => void) | undefined;
    projectId: string;
    rootPath?: string | undefined;
  }>,
) {
  const { client, document, onClose, onOpenDiff, projectId, rootPath: selectedRootPath } = props;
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
      <LazyProjectSourcePanel
        {...props}
        taskId={document.taskId ?? (document.projectId === undefined ? props.taskId : undefined)}
        onOpenDiff={
          change === undefined
            ? undefined
            : () => {
                onOpenDiff(change);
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
