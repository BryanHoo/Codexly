import { WorkbenchShell as Shell } from "@codexly/workbench/views/workbench-shell";
import type { WorkbenchShellProps } from "@codexly/workbench/workbench-shell-contracts";
import type { WorkbenchHost } from "@codexly/workbench/workbench-host";
import { WorkbenchSettingsPage } from "./workbench-settings-page.js";
import { WorkbenchPetLayer } from "../../pets/components/workbench-pet-layer.js";
import { WorkbenchComposer } from "@codexly/workbench/views/workbench-composer";

const host: WorkbenchHost = {
  Settings: WorkbenchSettingsPage,
  Pet: WorkbenchPetLayer,
  Composer: WorkbenchComposer,
};

export function WorkbenchShell(props: WorkbenchShellProps) {
  return <Shell {...props} host={host} />;
}
