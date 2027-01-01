import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import type { ProjectGitStatus } from "@codexly/protocol";

import { useTranslation } from "react-i18next";
import { actionErrorMessage } from "../action-notifications.js";
import type { AgentFileChange } from "@codexly/ui/core/file-change";
import {
  CommitChangesController,
  type CommitChangesControllerProps,
} from "./commit-changes-controller.js";

export function WorkbenchInspectorChanges({
  client,
  detailsError,
  storage,
  warn,
  detailsStatus,
  gitStatus,
  gitStatusError,
  onOpenFileDiff,
  onOpenHistory,
  projectId,
  rootPath,
}: Pick<CommitChangesControllerProps, "storage" | "warn"> &
  Readonly<{
    client: CommitChangesControllerProps["client"] | undefined;
    detailsError: Error | null;
    detailsStatus: ProjectGitStatus | undefined;
    gitStatus: ProjectGitStatus | undefined;
    gitStatusError: Error | null;
    onOpenFileDiff: (change: AgentFileChange) => void;
    onOpenHistory?: (() => void) | undefined;
    projectId: string | undefined;
    rootPath: string;
  }>) {
  const { i18n } = useTranslation("conversation");
  if (projectId !== undefined && client !== undefined && gitStatus !== undefined) {
    return (
      <CommitChangesController
        client={client}
        detailsError={detailsError}
        storage={storage}
        warn={warn}
        gitStatus={detailsStatus?.snapshot === gitStatus.snapshot ? detailsStatus : gitStatus}
        onOpenFileDiff={onOpenFileDiff}
        onOpenHistory={onOpenHistory}
        projectId={projectId}
        rootPath={rootPath}
      />
    );
  }
  if (gitStatusError !== null) {
    return (
      <p className="p-3 text-caption text-danger" role="alert">
        {actionErrorMessage(gitStatusError)}
      </p>
    );
  }
  return (
    <LoadingSkeleton
      className="p-3"
      label={i18n.t("inspector.gitLoading", { ns: "conversation" })}
    />
  );
}
