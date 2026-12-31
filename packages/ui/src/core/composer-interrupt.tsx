import type { AsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import type { RefObject } from "react";
import { resolveIdempotencyAttempt, type IdempotencyAttempt } from "./idempotency-attempt.js";

interface Client {
  interruptTurn(
    projectId: string,
    taskId: string,
    turnId: string,
    options: { idempotencyKey: string },
  ): Promise<unknown>;
}

export function interruptPromptTurn(
  client: Client,
  projectId: string,
  taskId: string,
  turnId: string,
  idempotencyKey: string,
) {
  return client.interruptTurn(projectId, taskId, turnId, { idempotencyKey });
}

export async function interruptComposerTurn(
  client: Client,
  projectId: string,
  scope: string,
  taskId: string,
  turnId: string,
  {
    actionLock,
    interruptAttempt,
    isCurrentScope,
    setIsSubmitting,
    setMutationError,
  }: {
    actionLock: AsyncActionLock;
    interruptAttempt: RefObject<IdempotencyAttempt | undefined>;
    isCurrentScope: (scope: string) => boolean;
    setIsSubmitting: (value: boolean) => void;
    setMutationError: (error: Error | null) => void;
  },
) {
  await actionLock.run(async () => {
    setIsSubmitting(true);
    setMutationError(null);
    // 202 只确认接收。相同回合显式重试沿用同一键，切换任务后丢弃旧视图更新。
    const attempt = resolveIdempotencyAttempt(
      interruptAttempt.current,
      JSON.stringify([projectId, taskId, turnId]),
    );
    interruptAttempt.current = attempt;
    try {
      await interruptPromptTurn(client, projectId, taskId, turnId, attempt.key);
    } catch (error) {
      if (isCurrentScope(scope))
        setMutationError(error instanceof Error ? error : new Error("Turn interruption failed"));
    } finally {
      if (isCurrentScope(scope)) setIsSubmitting(false);
    }
  });
}
