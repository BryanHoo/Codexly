import { TooltipLabel } from "./tooltip.js";
import type { ProjectGitCommit } from "@codexly/frontend-core/git-workspace-contract";
import { cn } from "../lib/utils.js";
import "./inspector-git.css";

export function GitCommitSummary({
  commit,
  compact,
  dateFormatter,
  unpushedLabel,
}: Readonly<{
  commit: ProjectGitCommit;
  compact: boolean;
  dateFormatter: Intl.DateTimeFormat;
  unpushedLabel: string;
}>) {
  const formattedDate = dateFormatter.format(new Date(commit.authoredAt));
  return (
    <span className="block w-full min-w-0">
      <span className="flex min-w-0 items-center gap-2">
        <TooltipLabel tip={commit.title}>
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-medium text-foreground",
              compact ? "text-label" : "text-body-small",
            )}
          >
            {commit.title}
          </span>
        </TooltipLabel>
        {commit.unpushed === true ? (
          <span
            className="inspector-remote-pill-brand shrink-0 rounded-pill bg-brand/10 px-1.5 py-0.5 text-meta font-medium text-brand"
            data-slot="git-unpushed-badge"
          >
            {unpushedLabel}
          </span>
        ) : null}
      </span>
      <span
        className={cn(
          "mt-1 flex min-w-0 items-center gap-1.5 tabular-nums text-muted-foreground",
          compact ? "text-meta" : "text-caption",
        )}
      >
        <code className="inspector-sha-pill shrink-0">{commit.sha.slice(0, compact ? 7 : 12)}</code>
        <span aria-hidden="true">·</span>
        <TooltipLabel tip={commit.authorEmail}>
          <span className="truncate">{commit.authorName}</span>
        </TooltipLabel>
        <span aria-hidden="true">·</span>
        <TooltipLabel tip={formattedDate}>
          <time
            className={cn(compact ? "min-w-0 truncate" : "shrink-0")}
            dateTime={commit.authoredAt}
          >
            {formattedDate}
          </time>
        </TooltipLabel>
      </span>
    </span>
  );
}
