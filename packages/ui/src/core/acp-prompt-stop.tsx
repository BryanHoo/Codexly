import { useState } from "react";

import type { PromptStopAttempt } from "@codexly/frontend-core/task-submission";

export type AcpPromptStopAttempt = PromptStopAttempt;

export function useAcpPromptStop(
  scope: string,
  stop: ((key: string) => Promise<unknown>) | undefined,
  onError: (error: Error) => void,
) {
  const [attempt, setAttempt] = useState<{
    scope: string;
    key: string;
    controller: AbortController;
    request?: Promise<void>;
  }>();
  const current = attempt?.scope === scope ? attempt : undefined;
  const [stopping, setStopping] = useState<AbortController | undefined>();
  return {
    pending: current !== undefined,
    stopping: current !== undefined && stopping === current.controller,
    begin: (key: string) => {
      if (!stop) return undefined;
      const controller = new AbortController();
      const attempt: NonNullable<typeof current> = { scope, key, controller };
      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => {
            reject(new Error("ACP 请求已取消"));
          },
          { once: true },
        );
      });
      setAttempt(attempt);
      return {
        signal: controller.signal,
        wait<T>(operation: Promise<T>): Promise<T> {
          return Promise.race([operation, cancelled]).catch(async (error: unknown) => {
            // 宿主可能先返回「未提交」，同一次停止的回执随后才到。
            await attempt.request;
            throw error;
          });
        },
        finish() {
          setAttempt((current) => (current === attempt ? undefined : current));
        },
      };
    },
    stop() {
      if (!stop || !current || current.request) return current?.request;
      setStopping(current.controller);
      current.request = stop(current.key)
        .then(() => {
          current.controller.abort();
        })
        .catch((error: unknown) => {
          onError(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          delete current.request;
          setStopping((value) => (value === current.controller ? undefined : value));
        });
      return current.request;
    },
  };
}
