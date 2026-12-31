import { taskIdentityContract } from "@codexly/frontend-core/testing/task-identity-contract";
import { createTaskStore } from "@codexly/client/runtime/task-store";

taskIdentityContract((initial) =>
  createTaskStore({ projectId: "project", taskId: "task" }, initial),
);
