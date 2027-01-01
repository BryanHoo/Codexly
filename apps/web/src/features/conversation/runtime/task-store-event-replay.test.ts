import type { AgentEvent, TaskEventModel } from "@codexly/protocol";
import { expectTypeOf, test } from "vitest";
import { runTaskEventReplayContract } from "@codexly/frontend-core/testing/task-event-replay";
import { createTaskStore } from "@codexly/client/runtime/task-store";

runTaskEventReplayContract((initial) =>
  createTaskStore({ projectId: "project", taskId: "task" }, initial),
);

// 默认消费模型必须与公开协议等价，审批类型不能因泛型重绑定而放宽状态。
test("默认共享事件模型保留公开协议与审批判别", () => {
  expectTypeOf<AgentEvent>().toExtend<TaskEventModel>();
  expectTypeOf<TaskEventModel>().toExtend<AgentEvent>();
  expectTypeOf<
    Extract<TaskEventModel, { type: "pending_request.created" }>["payload"]["request"]["status"]
  >().toEqualTypeOf<"pending">();
});
