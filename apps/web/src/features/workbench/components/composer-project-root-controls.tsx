import { Folder } from "lucide-react";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "../../../shared/components/core/tooltip.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { useTranslation } from "../../../i18n/i18n.js";
import type { WorkbenchComposerViewProps } from "./workbench-composer-view-contracts.js";
import { ProjectRootSelector } from "./project-root-selector.js";

export function ComposerProjectPathButton({
  disabled,
  onOpen,
  projectPath,
}: Readonly<{ disabled: boolean; onOpen: () => void; projectPath: string }>) {
  const { t } = useTranslation("workbench");
  const label = t("composer.openProjectFolder");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          className="w-fit min-w-0 max-w-full shrink gap-1 text-caption text-muted-foreground hover:bg-control-hover hover:text-foreground"
          contentAlign="start"
          disabled={disabled}
          onClick={onOpen}
          type="button"
          size="toolbar"
          variant="ghost"
        >
          <Folder aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">{formatDisplayPath(projectPath)}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function ComposerProjectRootControls({
  onOpen,
  onRootChange,
  projectPath,
  projectPathOpenAvailable = true,
  projectPathOpenDisabled,
  roots,
  selectedRootId,
}: Readonly<{
  onOpen: () => void;
  onRootChange: (rootId: string) => void;
  projectPath: string;
  projectPathOpenAvailable?: boolean;
  projectPathOpenDisabled: boolean;
  roots: WorkbenchComposerViewProps["projectRoots"];
  selectedRootId: string;
}>) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1" data-composer-project-root-controls="">
      <ProjectRootSelector onChange={onRootChange} roots={roots} value={selectedRootId} />
      {projectPathOpenAvailable ? (
        <div className="min-w-0 flex-1">
          <ComposerProjectPathButton
            disabled={projectPathOpenDisabled}
            onOpen={onOpen}
            projectPath={projectPath}
          />
        </div>
      ) : null}
    </div>
  );
}
