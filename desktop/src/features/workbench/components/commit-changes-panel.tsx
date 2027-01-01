import { appPreferenceStorage } from "../../../platform/tauri/app-storage.js";
import {commitFilePreview} from "@codexly/workbench/project-git-file-diff";
import type { DiscardProjectChangesRequest } from "@codexly/protocol";
import type { GitFailureKind } from "@codexly/frontend-core/git-recovery";
import type { PushProjectCommitsRequest } from "@codexly/protocol";
import { useMemo } from "react";
import { GitCommitWorkspace, type GitCommitWorkspaceProps } from "@codexly/ui/core/git-commit-workspace";
import type { CommitProjectChangesRequest, CommitProjectChangesResponse, PushProjectCommitsResponse, ProjectGitStatus } from "@/protocol/index.js";
import { useTranslation } from "../../../i18n/i18n.js";
import type { AgentFileChange } from "../../diff/file-change.js";
import { useFileNavigationViewPreference } from "@codexly/workbench/file-navigation-view-preference";
import { CommitChangesTreeSection } from "./commit-changes-tree.js";

export { collectCommitFileEntries } from "@codexly/ui/core/git-commit-workspace";

type CommitChangesPanelProps = Readonly<{
  onDiscard?: ((request: DiscardProjectChangesRequest) => Promise<unknown>) | undefined;
  error?: Error | null; gitStatus: ProjectGitStatus; draftScope?: string;
  isCommitting?: boolean; isPushing?: boolean; isGenerating?: boolean;
  isLoadingMore?: boolean; onLoadMore?: () => void;
  activeRemoteAction?: PushProjectCommitsRequest["action"] | null | undefined;
  onPush: () => Promise<void>;
  onRemoteAction?: (request: Omit<PushProjectCommitsRequest, "expectedSnapshot">, failureKind?: GitFailureKind) => Promise<void>;
  remoteResult?: PushProjectCommitsResponse | undefined; isInspectingRemote?: boolean;
  onCommit: (request: CommitProjectChangesRequest) => Promise<void>;
  onGenerateMessage?: GitCommitWorkspaceProps["onGenerateMessage"];
  onRefreshStatus?: GitCommitWorkspaceProps["onRefreshStatus"];
  onOpenFileDiff: (change: AgentFileChange) => void;
  onOpenHistory?: (() => void) | undefined;
  result?: CommitProjectChangesResponse | null; pushResult?: PushProjectCommitsResponse | null;
}>;

export function CommitChangesPanel(props: CommitChangesPanelProps) {
  const { gitStatus, onOpenFileDiff } = props;
  const { t, i18n } = useTranslation("workbench");
  const [fileViewMode, setFileViewMode] = useFileNavigationViewPreference("changes",appPreferenceStorage);
  const changes = useMemo(() => {
    // 暂存条目优先，每个文件仅展示一次，预览与实际提交使用相同版本。
    const byPath = new Map(gitStatus.staged.map((change) => [change.path, change]));
    for (const change of gitStatus.unstaged) if (!byPath.has(change.path)) byPath.set(change.path, change);
    return [...byPath.values()];
  }, [gitStatus]);
  const scope = JSON.stringify([props.draftScope ?? "repository", gitStatus.branch]);
  return <GitCommitWorkspace key={scope} {...props} language={i18n.resolvedLanguage ?? i18n.language} draftScope={scope} t={(key, values) => t(key, values ?? {})} viewMode={fileViewMode} onViewModeChange={setFileViewMode} totalChanges={gitStatus.totalChanges} complete={!gitStatus.nextCursor} renderChanges={(selected, onChange, disabled, search, onDiscardPaths, primarySectionAction) => {
    const filtered = search ? changes.filter((change) => change.path.toLowerCase().includes(search.toLowerCase())) : changes;
    return <CommitChangesTreeSection changes={filtered} primarySectionAction={primarySectionAction}
      emptyMessage={search && filtered.length === 0 ? t("commit.noMatchingFiles") : undefined}
      onDiscardPath={onDiscardPaths ? path => { onDiscardPaths([path]); } : undefined} discardLabel={i18n.language.startsWith("zh") ? "丢弃变更" : "Discard changes"} statsAvailable={gitStatus.stats !== undefined} label={t("commit.changes")} disabled={disabled} onOpenFileDiff={change=>{onOpenFileDiff(commitFilePreview(change, gitStatus));}} onSelectedPathsChange={onChange} selectedPaths={selected} viewMode={fileViewMode} />;
  }} />;
}
