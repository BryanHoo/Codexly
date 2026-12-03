import { useCallback, useSyncExternalStore } from "react";

type Attempt = Readonly<{ fingerprint: string; key: string }>;
type Submission = Readonly<{
  pending: boolean;
  error?: Error;
  attempt?: Attempt;
  uploadKeys?: ReadonlyMap<string, string>;
}>;
type Scope = string | undefined;

const submissions = new Map<string, Submission>();
const listeners = new Map<string, Set<() => void>>();

export function taskPromptScope(projectId: string, taskId: string | undefined): Scope {
  return taskId === undefined ? undefined : JSON.stringify([projectId, taskId]);
}

function publish(scope: string, state?: Submission): void {
  if (state) submissions.set(scope, state);
  else submissions.delete(scope);
  listeners.get(scope)?.forEach((listener) => {
    listener();
  });
}

export function useTaskPromptSubmission(scope: Scope) {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (scope === undefined) return () => undefined;
      const scoped = listeners.get(scope) ?? new Set<() => void>();
      listeners.set(scope, scoped);
      scoped.add(listener);
      return () => {
        scoped.delete(listener);
        if (scoped.size === 0) listeners.delete(scope);
      };
    },
    [scope],
  );
  const read = () => (scope === undefined ? undefined : submissions.get(scope));
  return useSyncExternalStore(subscribe, read, () => undefined);
}

export function beginTaskPrompt(scope: Scope) {
  const previous = scope === undefined ? undefined : submissions.get(scope);
  if (previous?.pending) return undefined;
  // 按任务保留在途占用与上次请求键，窗口卸载或切换时仍可用原身份重试。
  const pending = { pending: true };
  if (scope !== undefined) publish(scope, pending);
  let attempt = previous?.attempt;
  const uploadKeys = new Map<string, string>();
  return {
    uploadKey(id: string, create: () => string) {
      // 附件上传沿用原键，重试时才会拿到同一附件 ID 和同一回合指纹。
      const key = uploadKeys.get(id) ?? previous?.uploadKeys?.get(id) ?? create();
      uploadKeys.set(id, key);
      return key;
    },
    resolveAttempt(resolve: (previous?: Attempt) => Attempt) {
      attempt = resolve(attempt);
      return attempt;
    },
    finish(error?: Error) {
      if (scope === undefined || submissions.get(scope) !== pending) return;
      publish(
        scope,
        error ? { pending: false, error, uploadKeys, ...(attempt ? { attempt } : {}) } : undefined,
      );
    },
  };
}

export function useTaskPromptPending(projectId: string, taskId: string | undefined): boolean {
  return useTaskPromptSubmission(taskPromptScope(projectId, taskId))?.pending === true;
}
