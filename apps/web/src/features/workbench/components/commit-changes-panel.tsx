import type { DiscardProjectChangesRequest } from "@codexly/protocol";
import type { GitFailureKind } from "@codexly/frontend-core/git-recovery";
import type { PushProjectCommitsRequest } from "@codexly/protocol";
import { useMemo } from "react";
import {
  GitCommitWorkspace,
  type GitCommitWorkspaceProps,
} from "@codexly/ui/core/git-commit-workspace";
import type {
  CommitProjectChangesRequest,
  CommitProjectChangesResponse,
  PushProjectCommitsResponse,
  ProjectGitStatus,
} from "@codexly/protocol";
import { useTranslation } from "../../../i18n/i18n.js";
import type { AgentFileChange } from "../../diff/file-change.js";
import { useFileNavigationViewPreference } from "../../diff/file-navigation-view-preference.js";
import { CommitChangesTreeSection } from "./commit-changes-tree.js";

export { collectCommitFileEntries } from "@codexly/ui/core/git-commit-workspace";

type CommitChangesPanelProps = Readonly<{
  onDiscard?: ((request: DiscardProjectChangesRequest) => Promise<unknown>) | undefined;
  error?: Error | null;
  gitStatus: ProjectGitStatus;
  draftScope?: string;
  isCommitting?: boolean;
  isPushing?: boolean;
  isGenerating?: boolean;
  activeRemoteAction?: PushProjectCommitsRequest["action"] | null | undefined;
  onPush: () => Promise<void>;
  onRemoteAction?: (
    request: Omit<PushProjectCommitsRequest, "expectedSnapshot">,
    failureKind?: GitFailureKind,
  ) => Promise<void>;
  remoteResult?: PushProjectCommitsResponse | undefined;
  isInspectingRemote?: boolean;
  onCommit: (request: CommitProjectChangesRequest) => Promise<void>;
  onGenerateMessage?: GitCommitWorkspaceProps["onGenerateMessage"];
  onRefreshStatus?: GitCommitWorkspaceProps["onRefreshStatus"];
  onOpenFileDiff: (change: AgentFileChange) => void;
  onOpenHistory?: (() => void) | undefined;
  result?: CommitProjectChangesResponse | null;
  pushResult?: PushProjectCommitsResponse | null;
}>;

export function CommitChangesPanel(props: CommitChangesPanelProps) {
  const { gitStatus, onOpenFileDiff } = props;
  const { t, i18n } = useTranslation("workbench");
  const [fileViewMode, setFileViewMode] = useFileNavigationViewPreference("changes");
  const changes = useMemo(() => {
    // 暂存条目优先，每个文件仅展示一次，预览与实际提交使用相同版本。
    const byPath = new Map(gitStatus.staged.map((change) => [change.path, change]));
    for (const change of gitStatus.unstaged)
      if (!byPath.has(change.path)) byPath.set(change.path, change);
    return [...byPath.values()];
  }, [gitStatus]);
  const scope = JSON.stringify([props.draftScope ?? "repository", gitStatus.branch]);
  return (
    <GitCommitWorkspace
      key={scope}
      {...props}
      language={i18n.resolvedLanguage ?? i18n.language}
      draftScope={scope}
      t={(key, values) => t(key, values ?? {})}
      viewMode={fileViewMode}
      onViewModeChange={setFileViewMode}
      renderChanges={(
        selected,
        onChange,
        disabled,
        search,
        onDiscardPaths,
        primarySectionAction,
      ) => {
        const filtered = search
          ? changes.filter((change) => change.path.toLowerCase().includes(search.toLowerCase()))
          : changes;
        return (
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            data-slot="commit-changes-scroll"
          >
            <CommitChangesTreeSection
              changes={filtered}
              primarySectionAction={primarySectionAction}
              emptyMessage={
                search && filtered.length === 0 ? t("commit.noMatchingFiles") : undefined
              }
              onDiscardPath={
                onDiscardPaths
                  ? (path) => {
                      onDiscardPaths([path]);
                    }
                  : undefined
              }
              discardLabel={i18n.language.startsWith("zh") ? "丢弃变更" : "Discard changes"}
              label={t("commit.changes")}
              disabled={disabled}
              statsAvailable={gitStatus.stats !== undefined}
              onOpenFileDiff={(change) => {
                const staged = gitStatus.staged.some((entry) => entry.path === change.path);
                onOpenFileDiff(
                  change.diff
                    ? change
                    : {
                        ...change,
                        git: { snapshot: gitStatus.snapshot, side: staged ? "staged" : "unstaged" },
                      },
                );
              }}
              onSelectedPathsChange={onChange}
              selectedPaths={selected}
              viewMode={fileViewMode}
            />
          </div>
        );
      }}
    />
  );
}
