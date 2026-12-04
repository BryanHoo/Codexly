import { Type } from "@sinclair/typebox";

import { DateTimeSchema } from "./project-entity.js";
import { AgentEngineSchema } from "./agent-engine.js";

// 任务列表的公共字段由两端共用，扩展字段由各自的传输协议组合。
export const AgentTaskBaseSchema = Type.Object(
  {
    engine: Type.Optional(AgentEngineSchema),
    id: Type.String({ minLength: 1 }),
    pinned: Type.Boolean(),
    projectId: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    updatedAt: DateTimeSchema,
  },
  { additionalProperties: false },
);

export const ACP_PROJECT_CAPACITY = "ACP_PROJECT_CAPACITY";
export const ACP_PROJECT_CAPACITY_MESSAGE =
  "ACP 项目运行时已达上限。请稍后重试。如果持续出现，请等待正在执行的任务结束后重启 Codexly。";

export class AcpProjectCapacityError extends Error {
  readonly code = ACP_PROJECT_CAPACITY;

  constructor() {
    super(ACP_PROJECT_CAPACITY_MESSAGE);
    this.name = "AcpProjectCapacityError";
  }
}
