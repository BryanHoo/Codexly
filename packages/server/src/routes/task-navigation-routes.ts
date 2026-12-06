import {
  AgentTaskSessionIdResponseSchema,
  NavigableAgentTaskResponseSchema,
  TEMPORARY_TASK_SCOPE_ID,
} from "@codexly/protocol";
import type { FastifyInstance } from "fastify";
import { readNavigableProviderTask } from "../task-navigation.js";
import type { ServerRouteContext } from "./context.js";
import { ErrorResponseSchema, ProjectTaskParamsSchema } from "./schemas.js";

export function registerTaskNavigationRoutes(
  app: FastifyInstance,
  context: ServerRouteContext,
): void {
  app.get<{ Params: { projectId: string; taskId: string } }>(
    "/v1/projects/:projectId/tasks/:taskId/session-id",
    {
      schema: {
        params: ProjectTaskParamsSchema,
        response: { 200: AgentTaskSessionIdResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const { projectId, taskId } = request.params;
      // 只读当前持久绑定，避免为了复制而加载历史或创建会话。
      const task = await context.localCatalogStore?.catalog("task.read", { id: taskId });
      if (!task || (task.projectId ?? TEMPORARY_TASK_SCOPE_ID) !== projectId)
        return reply.code(404).send({ code: "TASK_NOT_FOUND", message: "Task not found" });
      return { sessionId: task.sessionId === "" ? null : task.sessionId };
    },
  );
  app.get<{ Params: { projectId: string; taskId: string } }>(
    "/v1/projects/:projectId/tasks/:taskId/navigation",
    {
      schema: {
        params: ProjectTaskParamsSchema,
        response: { 200: NavigableAgentTaskResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const project = await context.getProjectContext(request.params.projectId);
      if (project === undefined) {
        return reply.code(404).send({ code: "PROJECT_NOT_FOUND", message: "Project not found" });
      }
      const task = await readNavigableProviderTask(
        project.provider,
        project.scope.id,
        request.params.taskId,
      );
      if (task === null) return { task: null };
      const settings = await context.readEffectiveTaskSettings(
        request.params.projectId,
        request.params.taskId,
      );
      return {
        task: {
          checkpoint: project.eventStream.checkpoint,
          snapshot: { ...task, settings },
        },
      };
    },
  );
}
