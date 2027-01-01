import { TooltipLabel } from "@codexly/ui/core/tooltip";
import type { ProjectGitCommit } from "@codexly/protocol";
import { useInfiniteQuery } from "@tanstack/react-query";
import { GitBranch } from "lucide-react";
import { useMemo } from "react";

import i18n from "i18next";
import { useTranslation } from "react-i18next";
import { useWorkbenchClient } from "./project-context-state.js";
import { projectGitHistoryInfiniteQueryOptions } from "../project-query-options.js";
import type {
  CodexlyGitCommitReviewClient,
  CodexlyGitHistoryClient,
} from "../project-query-contracts.js";
import { GitHistoryContent } from "./git-history-list.js";

type GitHistoryClient = CodexlyGitHistoryClient & CodexlyGitCommitReviewClient;

export function GitHistoryPanel({
  client,
  onOpenCommit = () => undefined,
  projectId,
  rootPath,
}: Readonly<{
  client?: GitHistoryClient;
  onOpenCommit?: (commit: ProjectGitCommit, repository?: string) => void;
  projectId: string;
  rootPath: string;
}>) {
  useTranslation("conversation");
  const workbenchClient = useWorkbenchClient();
  const language = i18n.resolvedLanguage;
  // 历史仅属于当前项目根仓库，不维护子仓库标签或额外查询。
  const query = useInfiniteQuery(
    projectGitHistoryInfiniteQueryOptions(
      projectId,
      rootPath,
      undefined,
      true,
      client ?? workbenchClient,
    ),
  );
  const branch = query.data?.pages[0]?.branch;
  const displayBranch = branch === undefined ? null : (branch ?? "detached HEAD");
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language === "en" ? "en" : "zh-CN", {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [language],
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-slot="git-history-panel">
      <div className="inspector-history-branch flex shrink-0 items-center gap-1.5 px-3 py-2">
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <TooltipLabel tip={displayBranch ?? undefined}>
          <p className="min-w-0 truncate text-caption font-medium text-muted-foreground">
            {displayBranch === null
              ? i18n.t("gitHistory.branchLoading", { ns: "conversation" })
              : i18n.t("gitHistory.branch", { branch: displayBranch, ns: "conversation" })}
          </p>
        </TooltipLabel>
      </div>
      <div className="min-h-0 flex-1" data-slot="git-history-panels">
        <GitHistoryContent
          active
          compact
          dateFormatter={dateFormatter}
          panelId="git-history-panel"
          onSelectCommit={(commit) => {
            onOpenCommit(commit);
          }}
          query={query}
        />
      </div>
    </div>
  );
}
