import { useContext } from "react";
import {
  TimelineImageProvider as Provider,
  type TimelineImageProps,
} from "@codexly/workbench/views/timeline-image-provider";
import {
  ProjectDataContext,
  ProjectRootSelectionContext,
} from "@codexly/workbench/views/project-context-state";
import { codexlyClient } from "../../projects/project-query-contracts.js";

export function TimelineImageProvider(props: TimelineImageProps) {
  const data = useContext(ProjectDataContext);
  const rootSelections = useContext(ProjectRootSelectionContext)?.selectedRootIds;
  return (
    <Provider
      {...props}
      client={data?.client ?? codexlyClient}
      projects={data?.projects}
      rootSelections={rootSelections}
    />
  );
}
