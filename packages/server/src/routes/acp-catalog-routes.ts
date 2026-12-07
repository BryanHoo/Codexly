import {
  AcpAgentCatalogPageSchema,
  AcpAgentCatalogProgressSchema,
  AcpAgentRegistrationSchema,
  AgentEngineSchema,
  type AcpAgentRegistration,
  type AgentEngine,
} from "@codexly/protocol";
import type { AcpAgentServices } from "@codexly/core";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifySchema, FastifySchemaCompiler } from "fastify";
import { MutationHttpError, throwAcpInstallHttpError, type ServerRouteContext } from "./context.js";

const Params = Type.Object({ engine: AgentEngineSchema }, { additionalProperties: false });
const IdempotencyHeadersSchema = Type.Object({ "idempotency-key": Type.String({ minLength: 1 }) });

export function registerAcpCatalogRoutes(
  app: FastifyInstance,
  context: ServerRouteContext,
  service: AcpAgentServices["catalog"],
  validatorCompiler: FastifySchemaCompiler<FastifySchema>,
): void {
  const catalog = () => {
    if (!service) throw new MutationHttpError("PROVIDER_ERROR", "ACP catalog unavailable", 503);
    return service;
  };
  app.get<{ Querystring: { refresh?: string; cached?: string; checkUpdates?: string } }>(
    "/v1/acp/registry",
    { handlerTimeout: 360_000, schema: { response: { 200: AcpAgentCatalogPageSchema } } },
    (request) => {
      const registry = catalog();
      // 冷启动先读取宿主已保存的启用状态，完整目录检测独立运行。
      const result =
        request.query.checkUpdates === "true"
          ? registry.list(false, true)
          : request.query.refresh === "true" && registry.refresh
            ? registry.refresh()
            : registry.list(request.query.cached !== "true");
      return result.catch((error: unknown) =>
        throwAcpInstallHttpError(error, "读取 ACP Agent 目录失败"),
      );
    },
  );
  app.get(
    "/v1/acp/registry/progress",
    { schema: { response: { 200: AcpAgentCatalogProgressSchema } } },
    () => catalog().progress?.() ?? { operations: [] },
  );
  for (const action of ["install", "update", "remove"] as const)
    app.post<{ Body: { engine: AgentEngine }; Headers: { "idempotency-key": string } }>(
      `/v1/acp/registry/${action}`,
      {
        handlerTimeout: 360_000,
        validatorCompiler,
        schema: {
          body: Params,
          headers: IdempotencyHeadersSchema,
          response: { 200: AcpAgentCatalogPageSchema },
        },
      },
      (request) =>
        context.runIdempotent(
          [`acp-agent-${action}`, request.body.engine],
          request.headers["idempotency-key"],
          request.body,
          async () => {
            const registry = catalog();
            const mutate = registry[action];
            if (!mutate)
              throw new MutationHttpError("PROVIDER_ERROR", "ACP operation unavailable", 503);
            await mutate
              .call(registry, request.body.engine)
              .catch(action === "remove" ? undefined : throwAcpInstallHttpError);
            // 写入返回当前快照，不等待目录中正在自动安装的其他 Agent。
            return registry
              .list(false)
              .catch(
                action === "remove"
                  ? undefined
                  : (error: unknown) =>
                      throwAcpInstallHttpError(error, "安装操作已完成，但刷新 Agent 目录失败"),
              );
          },
        ),
    );
  app.put<{ Body: AcpAgentRegistration; Headers: { "idempotency-key": string } }>(
    "/v1/acp/registry/configuration",
    {
      validatorCompiler,
      schema: {
        body: AcpAgentRegistrationSchema,
        headers: IdempotencyHeadersSchema,
        response: { 200: AcpAgentCatalogPageSchema },
      },
    },
    (request) =>
      context.runIdempotent(
        ["acp-agent-configure", request.body.engine],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          await catalog().configure(request.body);
          return catalog().list(false);
        },
      ),
  );
}
