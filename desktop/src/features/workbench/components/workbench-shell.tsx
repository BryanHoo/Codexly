import { WorkbenchShell as Shell } from "@codexly/workbench/views/workbench-shell";
import type { WorkbenchShellProps } from "@codexly/workbench/workbench-shell-contracts";
import type { WorkbenchHost } from "@codexly/workbench/workbench-host";
import { WorkbenchSettingsPage } from "./workbench-settings-page.js";
import { WorkbenchPetLayer } from "../../pets/components/workbench-pet-layer.js";
import { WorkbenchComposer } from "./workbench-composer.js";
import { TerminalWorkbench } from "../../terminal/components/terminal-workbench.js";
import { nativeUpdater } from "../../../platform/tauri/native-updater.js";
import { saveConversationExport } from "../../../platform/tauri/conversation-export.js";

const host: WorkbenchHost = {
  Settings: WorkbenchSettingsPage,
  Pet: WorkbenchPetLayer,
  Composer: WorkbenchComposer,
  native: {
    Main: TerminalWorkbench,
    updater: nativeUpdater,
    saveConversation: saveConversationExport,
  },
};

export function WorkbenchShell(props: WorkbenchShellProps) {
  return <Shell {...props} host={host} />;
}
