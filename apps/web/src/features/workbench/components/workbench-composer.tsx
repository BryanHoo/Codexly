import { useAccess } from "../../access/access-context.js";
import { WorkbenchComposer as Composer } from "@codexly/workbench/views/workbench-composer";
import type { WorkbenchComposerProps } from "@codexly/workbench/workbench-composer-contracts";
export * from "@codexly/workbench/workbench-composer-contracts";
export * from "@codexly/workbench/composer-state";

export function WorkbenchComposer(props: WorkbenchComposerProps) {
  const { status } = useAccess();
  return <Composer {...props} showDeploymentHostAttachments={status?.mode === "lan"} />;
}
