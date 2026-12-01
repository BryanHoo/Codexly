import { retainTaskExecution } from "../task-execution-lifecycle.js";
import { readLocalTaskCreationSettings } from "../task-creation-settings.js";
import { PendingRequestResolutionError } from "@codexly/core";
import { withAcpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import {
  StopAgentSessionRequestSchema,
  StopAgentSessionResponseSchema,
  type StopAgentSessionRequest,
  AgentMutationErrorSchema,
  InterruptAgentTurnRequestSchema,
  InterruptAgentTurnResponseSchema,
  ResolvePendingRequestRequestSchema,
  ResolvePendingRequestResponseSchema,
  StartAgentTaskRequestSchema,
  StartAgentTaskResponseSchema,
  StartAgentTurnRequestSchema,
  StartAgentTurnResponseSchema,
  SteerAgentTurnRequestSchema,
  SteerAgentTurnResponseSchema,
  type ResolvePendingRequestRequest,
  type StartAgentTaskRequest,
  type StartAgentTurnRequest,
  type SteerAgentTurnRequest,
} from "@codexly/protocol";
import type { FastifyPluginCallback } from "fastify";
import { MutationHttpError, type ServerRouteContext } from "./context.js";
import { ProjectRootScopeError, resolveProjectRoot } from "../project-root-scope.js";
import { GitWorktreeError } from "../git-worktree.js";
import {
  IdempotencyHeadersSchema,
  ProjectParamsSchema,
  ProjectTaskParamsSchema,
  ProjectTaskPendingRequestParamsSchema,
  ProjectTaskTurnParamsSchema,
} from "./schemas.js";

export const registerTurnRoutes: FastifyPluginCallback<ServerRouteContext> = (
  app,
  context,
  done,
) => {
  const {
    assertValidProjectDefaults,
    attachmentStore,
    fingerprintPayload,
    getProjectContext,
    idempotencyCacheSize,
    listModels,
    readInheritedTaskSettings,
    projectRepository,
    resolveProjectWorktree,
    resolveProviderTurnInput,
    runIdempotent,
    settingsRepository,
    taskStartRecoveries,
    toPendingRequestHttpError,
  } = context;

  app.post<{
    Body: StopAgentSessionRequest;
    Headers: { "idempotency-key": string };
    Params: { projectId: string; taskId: string };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/session/stop",
    {
      schema: {
        body: StopAgentSessionRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectTaskParamsSchema,
        response: {
          202: StopAgentSessionResponseSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const response = await runIdempotent(
        ["stop-session", request.params.projectId, request.params.taskId],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          if (request.body.taskId !== request.params.taskId)
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          const project = await getProjectContext(request.params.projectId);
          if (!project) throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
          const task = await project.provider.readTask(request.params.taskId);
          if (task?.projectId !== project.scope.id)
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          if (!project.provider.stopSession)
            throw new MutationHttpError("PROVIDER_ERROR", "Session control unavailable", 503);
          // 父回合可以已经完成，不能复用要求 turn.running 的中断校验。
          await project.provider.stopSession(request.params.taskId, request.body.backgroundTaskId);
          return { status: "accepted" as const, taskId: request.params.taskId };
        },
      );
      return reply.code(202).send(response);
    },
  );

  app.post<{
    Body: StartAgentTaskRequest;
    Headers: { "idempotency-key": string };
    Params: { projectId: string };
  }>(
    "/v1/projects/:projectId/tasks",
    {
      schema: {
        body: StartAgentTaskRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectParamsSchema,
        response: {
          201: StartAgentTaskResponseSchema,
          400: AgentMutationErrorSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          502: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const context = await getProjectContext(request.params.projectId);
      if (context === undefined) {
        throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
      }
      const task = await runIdempotent(
        ["start-task", request.params.projectId],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          const recoveryKey = JSON.stringify([
            "start-task",
            request.params.projectId,
            request.headers["idempotency-key"],
          ]);
          const fingerprint = fingerprintPayload(request.body);
          let recovery = taskStartRecoveries.get(recoveryKey);
          if (recovery !== undefined && recovery.fingerprint !== fingerprint) {
            throw new MutationHttpError(
              "IDEMPOTENCY_CONFLICT",
              "Idempotency key was already used with another request",
              409,
            );
          }
          if (recovery === undefined) {
            if (taskStartRecoveries.size >= idempotencyCacheSize) {
              throw new Error("Task creation recovery capacity is exhausted");
            }
            const defaults =
              request.body.engine === "claude"
                ? undefined
                : context.provider.readTaskMetadata === undefined
                  ? await readInheritedTaskSettings(request.params.projectId)
                  : await readLocalTaskCreationSettings(
                      settingsRepository,
                      request.params.projectId,
                    );
            let workspacePath: string | undefined;
            if (request.body.worktreePath !== undefined) {
              if (request.body.rootPath === undefined) {
                throw new MutationHttpError("INVALID_REQUEST", "Project root is required", 400);
              }
              try {
                const rootPath = await resolveProjectRoot(
                  projectRepository,
                  request.params.projectId,
                  request.body.rootPath,
                );
                workspacePath = (await resolveProjectWorktree(rootPath, request.body.worktreePath))
                  .path;
              } catch (error) {
                if (error instanceof GitWorktreeError || error instanceof ProjectRootScopeError) {
                  throw new MutationHttpError("INVALID_REQUEST", "Git worktree is invalid", 400);
                }
                throw error;
              }
            } else if (request.body.rootPath !== undefined) {
              throw new MutationHttpError("INVALID_REQUEST", "Git worktree path is required", 400);
            }
            // 原 Project 保留任务归属，worktree 只覆盖所选引擎的任务 cwd。
            const task =
              workspacePath === undefined && request.body.engine === undefined
                ? await context.provider.startTask()
                : await context.provider.startTask({
                    ...(workspacePath === undefined ? {} : { workspacePath }),
                    ...(request.body.engine ? { engine: request.body.engine } : {}),
                  });
            // Provider 已创建 Task 后立即保留恢复状态，后续落库重试不能再次创建 Task。
            recovery = {
              fingerprint,
              ...(defaults === undefined ? {} : { settings: defaults }),
              task,
            };
            taskStartRecoveries.set(recoveryKey, recovery);
          }
          if (recovery.settings !== undefined)
            await settingsRepository.writeTaskSettings(
              request.params.projectId,
              recovery.task.id,
              recovery.settings,
            );
          taskStartRecoveries.delete(recoveryKey);
          return recovery.task;
        },
      );
      return reply.code(201).send({ task });
    },
  );

  app.post<{
    Body: StartAgentTurnRequest;
    Headers: { "idempotency-key": string };
    Params: { projectId: string; taskId: string };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/turns",
    {
      schema: {
        body: StartAgentTurnRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectTaskParamsSchema,
        response: {
          201: StartAgentTurnResponseSchema,
          400: AgentMutationErrorSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          502: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const started = await runIdempotent(
        ["start-turn", request.params.projectId, request.params.taskId],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          const context = await getProjectContext(request.params.projectId);
          if (context === undefined) {
            throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
          }
          const release = await retainTaskExecution(context, request.params.taskId);
          try {
            const task = await context.provider.readTask(request.params.taskId);
            if (task?.projectId !== context.scope.id) {
              throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
            }
            const { attachmentIds, providerInput } = await resolveProviderTurnInput(
              request.params.projectId,
              request.body.input,
              context.provider,
              request.params.taskId,
            );
            const turnOptions = request.body.options;
            if (
              turnOptions.engineOptions &&
              turnOptions.engineOptions.engine !== (task.engine ?? "codex")
            )
              throw new MutationHttpError(
                "INVALID_REQUEST",
                "Options belong to another engine",
                400,
              );
            assertValidProjectDefaults(await listModels(task.engine), turnOptions);
            // Turn 设置先落库，Provider 成功或进程退出后都能恢复用户最后一次完整选择。
            await settingsRepository.writeTaskSettings(
              request.params.projectId,
              request.params.taskId,
              turnOptions,
            );
            // 先固定事件起点，首轮启动期间产生的事件由前端从该位置完整回放。
            const checkpoint = context.eventStream.checkpoint;
            const turn = await context.provider.startTurn(
              request.params.taskId,
              providerInput,
              turnOptions,
            );
            // 只有 Provider 确认启动成功后才消费附件，网络失败仍允许原请求重试。
            await attachmentStore.consume(
              request.params.projectId,
              attachmentIds,
              turn.status === "running" ? turn.id : undefined,
            );
            return { checkpoint, turn };
          } finally {
            release();
          }
        },
      );
      return reply.code(201).send({
        checkpoint: started.checkpoint,
        taskId: request.params.taskId,
        turn: started.turn,
      });
    },
  );

  app.post<{
    Body: SteerAgentTurnRequest;
    Headers: { "idempotency-key": string };
    Params: { projectId: string; taskId: string; turnId: string };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/turns/:turnId/steer",
    {
      schema: {
        body: SteerAgentTurnRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectTaskTurnParamsSchema,
        response: {
          202: SteerAgentTurnResponseSchema,
          400: AgentMutationErrorSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          502: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const response = await runIdempotent(
        ["steer-turn", request.params.projectId, request.params.taskId, request.params.turnId],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          if (request.body.taskId !== request.params.taskId) {
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          }
          const context = await getProjectContext(request.params.projectId);
          if (context === undefined) {
            throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
          }
          const task = await context.provider.readTask(request.params.taskId);
          if (task?.projectId !== context.scope.id) {
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          }
          const turn = task.turns.find((item) => item.id === request.params.turnId);
          if (turn === undefined) {
            throw new MutationHttpError("TURN_NOT_FOUND", "Turn not found", 404);
          }
          if (turn.status !== "running") {
            throw new MutationHttpError("TURN_NOT_RUNNING", "Turn is not running", 409);
          }

          const { attachmentIds, providerInput } = await resolveProviderTurnInput(
            request.params.projectId,
            request.body.input,
            context.provider,
            request.params.taskId,
          );
          const key = task.acpSession?.canSteer ? request.headers["idempotency-key"] : undefined;
          await context.provider.steerTurn(
            request.params.taskId,
            request.params.turnId,
            withAcpSteeringMessageId(providerInput, turn.id, key),
          );
          // Provider 接受引导后才消费附件，失败时原请求仍可安全重试。
          await attachmentStore.consume(
            request.params.projectId,
            attachmentIds,
            request.params.turnId,
          );
          return {
            status: "accepted" as const,
            taskId: request.params.taskId,
            turnId: request.params.turnId,
          };
        },
      );
      return reply.code(202).send(response);
    },
  );

  app.post<{
    Body: { taskId: string };
    Headers: { "idempotency-key": string };
    Params: { projectId: string; taskId: string; turnId: string };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/turns/:turnId/interrupt",
    {
      schema: {
        body: InterruptAgentTurnRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectTaskTurnParamsSchema,
        response: {
          202: InterruptAgentTurnResponseSchema,
          400: AgentMutationErrorSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          502: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const response = await runIdempotent(
        ["interrupt-turn", request.params.projectId, request.params.taskId, request.params.turnId],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          if (request.body.taskId !== request.params.taskId) {
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          }
          const context = await getProjectContext(request.params.projectId);
          if (context === undefined) {
            throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
          }
          const task = await context.provider.readTask(request.params.taskId);
          if (task?.projectId !== context.scope.id) {
            throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
          }
          const turn = task.turns.find((item) => item.id === request.params.turnId);
          if (turn === undefined) {
            throw new MutationHttpError("TURN_NOT_FOUND", "Turn not found", 404);
          }
          // 停止是幂等操作：预检时回合已结束则直接确认，避免把完成竞态显示为失败。
          // 仅中断指定的运行中回合，不能误停随后启动的新回合；任务与回合归属仍须校验。
          if (turn.status === "running") {
            await context.provider.interruptTurn(request.params.taskId, request.params.turnId);
          }
          return {
            status: "interrupting" as const,
            taskId: request.body.taskId,
            turnId: request.params.turnId,
          };
        },
      );
      return reply.code(202).send(response);
    },
  );

  app.post<{
    Body: ResolvePendingRequestRequest;
    Headers: { "idempotency-key": string };
    Params: { projectId: string; requestId: string; taskId: string };
  }>(
    "/v1/projects/:projectId/tasks/:taskId/pending-requests/:requestId/resolve",
    {
      schema: {
        body: ResolvePendingRequestRequestSchema,
        headers: IdempotencyHeadersSchema,
        params: ProjectTaskPendingRequestParamsSchema,
        response: {
          200: ResolvePendingRequestResponseSchema,
          400: AgentMutationErrorSchema,
          404: AgentMutationErrorSchema,
          409: AgentMutationErrorSchema,
          502: AgentMutationErrorSchema,
          503: AgentMutationErrorSchema,
        },
      },
    },
    async (request) => {
      if (
        request.body.projectId !== request.params.projectId ||
        request.body.taskId !== request.params.taskId
      ) {
        throw new MutationHttpError(
          "PENDING_REQUEST_MISMATCH",
          "Pending request identity does not match",
          409,
        );
      }
      const context = await getProjectContext(request.params.projectId);
      if (context === undefined) {
        throw new MutationHttpError("PROJECT_NOT_FOUND", "Project not found", 404);
      }
      const task = await context.provider.readTask(request.params.taskId);
      if (task?.projectId !== context.scope.id) {
        throw new MutationHttpError("TASK_NOT_FOUND", "Task not found", 404);
      }
      const resolvedRequest = await runIdempotent(
        [
          "resolve-pending-request",
          request.params.projectId,
          request.params.taskId,
          request.params.requestId,
        ],
        request.headers["idempotency-key"],
        request.body,
        async () => {
          try {
            return await context.provider.resolvePendingRequest({
              ...request.body,
              requestId: request.params.requestId,
            });
          } catch (error) {
            if (error instanceof PendingRequestResolutionError) {
              throw toPendingRequestHttpError(error);
            }
            throw error;
          }
        },
      );
      return { request: resolvedRequest };
    },
  );
  done();
};
