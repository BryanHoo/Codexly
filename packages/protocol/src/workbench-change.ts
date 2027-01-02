import { Type, type Static } from "@sinclair/typebox";

// 工作区只广播资源身份；正文、问题答案与附件仍通过已鉴权的读取接口取得。
export const CatalogChangeSchema = Type.Object(
  {
    type: Type.Literal("catalog.changed"),
    reset: Type.Boolean(),
    projects: Type.Boolean(),
    preferences: Type.Boolean(),
    tasks: Type.Array(Type.String({ minLength: 1 }), { maxItems: 128 }),
    queues: Type.Array(Type.Tuple([Type.String({ minLength: 1 }), Type.String({ minLength: 1 })]), {
      maxItems: 128,
    }),
  },
  { additionalProperties: false },
);
export type CatalogChange = Readonly<Static<typeof CatalogChangeSchema>>;
export const WorkbenchChangeSchema = Type.Union([
  CatalogChangeSchema,
  Type.Object({ type: Type.Literal("connections.changed") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("task-activity.changed") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("workbench.ready") }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal("project-tasks.changed"),
      projectId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("project-todos.changed"),
      projectId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("async-questions.changed"),
      projectId: Type.String({ minLength: 1 }),
      taskId: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
]);
export type WorkbenchChange = Readonly<Static<typeof WorkbenchChangeSchema>>;
