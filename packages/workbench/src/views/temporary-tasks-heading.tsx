import { useServerScope } from "@codexly/ui/core/server-scope";
import { projectRouteId } from "@codexly/frontend-core/split-task-navigation";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";
import { Archive, MessageSquareText, Plus } from "lucide-react";

import { useTranslation } from "react-i18next";
import { Button } from "@codexly/ui/core/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@codexly/ui/core/tooltip";
import type { ArchivedTaskScope } from "./archived-tasks-dialog.js";

type TemporaryTasksHeadingProps = Readonly<{
  expanded: boolean;
  onCreate: () => void;
  onOpenArchived: (scope: ArchivedTaskScope) => void;
  onToggle: () => void;
}>;

export function TemporaryTasksHeading({
  expanded,
  onCreate,
  onOpenArchived,
  onToggle,
}: TemporaryTasksHeadingProps) {
  const { t } = useTranslation("workbench");
  const server = useServerScope();
  const temporaryTasksName = t("sidebar.temporaryTasks");
  const hoverActionClassName =
    "touch-visible-action opacity-0 transition-[color,background-color,opacity] focus-visible:opacity-100 group-hover/temporary:opacity-100";

  return (
    <div className="group/temporary flex h-8 items-center gap-0.5 text-muted-foreground">
      <Button
        aria-controls={projectRouteId("temporary-tasks-content", server?.id)}
        aria-expanded={expanded}
        size="row"
        className={`min-w-0 flex-1 gap-2 font-medium ${expanded ? "text-foreground" : "text-muted-foreground"}`}
        contentAlign="start"
        id={projectRouteId("temporary-tasks-title", server?.id)}
        onClick={onToggle}
        type="button"
        variant="ghost"
      >
        <MessageSquareText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">{temporaryTasksName}</span>
      </Button>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={t("sidebar.archived")}
            className={hoverActionClassName}
            id={`project-actions-${projectRouteId(TEMPORARY_TASK_SCOPE_ID, server?.id)}`}
            onClick={() => {
              onOpenArchived({ id: TEMPORARY_TASK_SCOPE_ID, name: temporaryTasksName });
            }}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Archive className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("sidebar.archived")}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={t("sidebar.newTask")}
            className={hoverActionClassName}
            onClick={onCreate}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("sidebar.newTask")}</TooltipContent>
      </Tooltip>
    </div>
  );
}
