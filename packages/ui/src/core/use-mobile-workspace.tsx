import { useSyncExternalStore } from "react";
import {
  getMobileWorkspace,
  getServerMobileWorkspace,
  subscribeMobileWorkspace,
} from "@codexly/frontend-core/workbench-panel-breakpoints";

export function useMobileWorkspace() {
  return useSyncExternalStore(
    subscribeMobileWorkspace,
    getMobileWorkspace,
    getServerMobileWorkspace,
  );
}
