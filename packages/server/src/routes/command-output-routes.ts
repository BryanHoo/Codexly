import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { AgentRuntimeProvider } from "@codexly/core";
import { withGenerationCancellation } from "./generation-cancellation.js";

export function registerCommandOutputRoutes(
  app: FastifyInstance,
  output: NonNullable<AgentRuntimeProvider["commandOutput"]>,
) {
  app.get<{
    Params: { projectId: string; taskId: string; outputId: string };
    Querystring: { cursor: number };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/command-output/:outputId",
    {
      schema: {
        params: Type.Object({
          projectId: Type.String({ minLength: 1, maxLength: 256 }),
          taskId: Type.String({ minLength: 1, maxLength: 256 }),
          outputId: Type.String({ format: "uuid" }),
        }),
        querystring: Type.Object({ cursor: Type.Integer({ minimum: 0, maximum: 256 * 1024 }) }),
      },
    },
    async (request, reply) => {
      const { projectId, taskId, outputId } = request.params;
      reply.header("cache-control", "no-store");
      const page = await withGenerationCancellation(
        request,
        reply,
        (signal) => output.read(projectId, taskId, outputId, request.query.cursor, signal),
        "Command output request timed out",
      );
      if (!page) return reply.code(404).send({ message: "Command output unavailable" });
      return page;
    },
  );
}
