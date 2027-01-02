import { useServerScope } from "@codexly/ui/core/server-scope";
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
  // 原生拖放给出本机路径，不能交给其他服务器读取。远程附件使用文件选择上传。
  const server = useServerScope();
  return (
    <Composer
      {...props}
      {...(!server && { nativeDrop })}
      {...(terminal && {
        terminal: { Footer: TerminalFooter, trigger: <TerminalStatusTrigger /> },
      })}
    />
  );
}
