import { TriangleAlert } from "lucide-react";
import { Button } from "./button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";

export function MissingProjectFolder({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button aria-label={label} onClick={onClick} size="icon-sm" type="button" variant="ghost">
          <TriangleAlert className="size-4 text-warning" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs break-words [overflow-wrap:anywhere]">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
