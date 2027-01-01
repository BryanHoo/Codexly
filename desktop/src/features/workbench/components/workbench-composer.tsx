import { useContext, useMemo } from "react";
import { createNativeAttachmentDrop } from "../../../platform/tauri/attachment-drop.js";
import { TerminalContext, TerminalFooter } from "../../terminal/components/terminal-context.js";
import { TerminalStatusTrigger } from "../../terminal/components/terminal-status-trigger.js";
import { WorkbenchComposer as Composer } from "@codexly/workbench/views/workbench-composer";
import type { WorkbenchComposerProps } from "@codexly/workbench/workbench-composer-contracts";
export * from "@codexly/workbench/workbench-composer-contracts";
export * from "@codexly/workbench/composer-state";

export function WorkbenchComposer(props: WorkbenchComposerProps) {
  const { client, projectId } = props;
  const nativeDrop = useMemo(
    () => createNativeAttachmentDrop(client, projectId),
    [client, projectId],
  );
  const terminal = useContext(TerminalContext);
  return (
    <Composer
      {...props}
      nativeDrop={nativeDrop}
      {...(terminal && {
        terminal: { Footer: TerminalFooter, trigger: <TerminalStatusTrigger /> },
      })}
    />
  );
}
