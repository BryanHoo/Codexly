import { Type, type Static } from "@sinclair/typebox";
import { TaskSearchQuerySchema } from "./global-search.js";
import { AgentTaskSchema } from "./agent-attachments.js";

export const TaskCatalogQuerySchema = Type.Object(
  { engines: TaskSearchQuerySchema.properties.engines, pinned: Type.Optional(Type.Literal(true)) },
  { additionalProperties: false },
);
export type TaskCatalogQuery = Readonly<Static<typeof TaskCatalogQuerySchema>>;
export type ListTasksOptions = TaskCatalogQuery &
  Readonly<{
    archived?: true;
    completed?: true;
    cursor?: string;
    limit?: number;
    searchTerm?: string;
  }>;

export const AgentTaskCatalogSchema = Type.Object(
  { data: Type.Array(AgentTaskSchema, { maxItems: 10000 }) },
  { additionalProperties: false },
);
export type AgentTaskCatalog = Readonly<Static<typeof AgentTaskCatalogSchema>>;
