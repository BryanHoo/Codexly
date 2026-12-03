import { randomUUID } from "node:crypto";

import type { AgentProvider, AgentTaskScope } from "@codexly/core";
import type { FastifyBaseLogger } from "fastify";

import { AgentEventStream, type AgentEventStreamOptions } from "./agent-event-stream.js";
import type { AttachmentStore } from "./attachment-store.js";
import { errorDiagnostics } from "./error-diagnostics.js";
import { invalidateProjectGitBranchCache } from "./git-working-tree.js";
import type { ProjectRuntimeContext } from "./routes/context.js";
import type { WorkbenchChanges } from "./workbench-changes.js";

export function createProjectRuntimeContext(
  options: Readonly<{
    attachmentStore: AttachmentStore;
    eventBufferSize?: number;
    eventProvider: AgentEventStreamOptions["provider"];
    eventSessionId?: string;
    onActivity: () => void;
    workbenchChanges?: WorkbenchChanges;
    onAttachmentReleaseError: (error: unknown) => void;
    logger?: FastifyBaseLogger;
    onTurnCompleted?: (
      runtime: Readonly<{
        eventStream: AgentEventStream;
        projectId: string;
        provider: AgentProvider;
        taskId: string;
      }>,
    ) => Promise<void>;
    scope: AgentTaskScope;
    provider: AgentProvider;
  }>,
): ProjectRuntimeContext {
  const eventStream = new AgentEventStream({
    ...(options.eventBufferSize === undefined ? {} : { capacity: options.eventBufferSize }),
    provider: options.eventProvider,
    sessionId: options.eventSessionId ?? randomUUID(),
  });
  const readCheckpoint = () => eventStream.checkpoint;
  const { attachmentStore, onAttachmentReleaseError, provider, scope } = options;
  return {
    eventStream,
    provider,
    scope,
    transportMetrics: { activeClients: 0, slowClientDisconnects: 0 },
    unsubscribe: provider.subscribeEvents((event) => {
      options.onActivity();
      if (
        event.type === "turn.started" ||
        event.type === "turn.completed" ||
        event.type === "provider.error"
      ) {
        // 只记录回合边界和固定状态，不序列化包含消息和工具结果的事件。
        const identity = {
          component: "acp",
          projectId: scope.id,
          taskId: event.taskId,
          turnId: event.turnId,
          provider: event.provider,
        };
        if (event.type === "provider.error") {
          options.logger?.[event.payload.willRetry ? "warn" : "error"]({
            ...identity,
            event: "agent_provider_error",
            errorCode: event.payload.code,
            retryable: Number(event.payload.willRetry),
          });
        } else {
          const { status, stopReason } = event.payload.turn;
          options.logger?.[
            status === "failed"
              ? "error"
              : status === "interrupted" && stopReason !== "cancelled"
                ? "warn"
                : "info"
          ]({
            ...identity,
            event: event.type === "turn.started" ? "agent_turn_started" : "agent_turn_completed",
            status,
            stopReason,
          });
        }
      }
      if (event.type === "turn.completed") {
        // Turn 终态到达后异步释放上传附件，不阻塞事件发布链路。
        void attachmentStore
          .releaseTurn(scope.id, event.payload.turn.id)
          .catch(onAttachmentReleaseError);
        // 权威持久队列在 Turn 终态后串行续发；编辑锁会让 startNext 保持等待。
        void options
          .onTurnCompleted?.({
            eventStream,
            projectId: scope.id,
            provider,
            taskId: event.taskId,
          })
          .catch((error: unknown) => {
            options.logger?.error({
              ...errorDiagnostics(error),
              component: "acp",
              event: "acp_queue_dispatch_failed",
              projectId: scope.id,
              taskId: event.taskId,
              turnId: event.turnId,
            });
          });
      }
      if (event.type === "project.git_metadata_changed") {
        // 先失效分支候选，再让客户端读取一次完整 Git 状态。
        invalidateProjectGitBranchCache(event.payload.rootPath);
      }
      eventStream.publish(event);
      options.workbenchChanges?.publishAgentEvent(scope.id, event, readCheckpoint);
    }),
  };
}
