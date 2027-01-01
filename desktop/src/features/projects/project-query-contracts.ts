import { createWorkbenchClient } from "@codexly/workbench/project-query-contracts";
import { daemonTransport } from "../../platform/tauri/daemon-transport.js";
export * from "@codexly/workbench/project-query-contracts";

export const nativeClient = createWorkbenchClient(daemonTransport);
