import { runInterruptedReplyContract } from "@codexly/frontend-core/testing/interrupted-replies-contract";
import { createTaskStore } from "@codexly/client/runtime/task-store";

runInterruptedReplyContract((initial, storage) =>
  createTaskStore({ projectId: "project", taskId: "task" }, initial, storage),
);
