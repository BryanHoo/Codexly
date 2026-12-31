import { ProjectRuntimeManager } from "./project-runtime-manager.js";
import type {
  CodexlyRuntimeClient,
  ProjectRuntimeManagerOptions as ManagerOptions,
} from "./project-runtime-history.js";
export { ProjectRuntimeManager };

export function createProjectRuntimeManager(
  client: CodexlyRuntimeClient,
  options: ManagerOptions = {},
): ProjectRuntimeManager {
  return new ProjectRuntimeManager(client, options);
}

export * from "./project-runtime-history.js";
