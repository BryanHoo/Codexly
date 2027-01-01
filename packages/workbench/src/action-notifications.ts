import {
  actionResults,
  displayError,
  notificationGuidance,
  mutationResult,
  type ActionResult,
} from "@codexly/frontend-core/action-feedback";
import { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";
import { ACP_PROJECT_CAPACITY } from "@codexly/protocol";
import { isForkHistoryDeletionError } from "@codexly/frontend-core/task-deletion-error";
import { MutationCache } from "@tanstack/react-query";
import { notifyAcpProjectCapacity, toast } from "@codexly/ui/core/notifications";

import i18n from "i18next";

export const ACTION_NOTIFICATION_META_KEY = "actionNotification";

type ActionNotificationOptions = Readonly<{
  error?: boolean;
  successMessage?: false | string;
}>;

function readNotificationOptions(
  mutation: Readonly<{ meta: Readonly<Record<string, unknown>> | undefined }>,
): ActionNotificationOptions | false | undefined {
  const value = mutation.meta?.[ACTION_NOTIFICATION_META_KEY];
  if (value === false) return false;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;

  const error = "error" in value && typeof value.error === "boolean" ? value.error : undefined;
  const successMessage =
    "successMessage" in value &&
    (typeof value.successMessage === "string" || value.successMessage === false)
      ? value.successMessage
      : undefined;
  return {
    ...(error === undefined ? {} : { error }),
    ...(successMessage === undefined ? {} : { successMessage }),
  };
}

// 配对和启动失败可能早于语言资源就绪。通知不能把成功的后台操作变成失败。
const actionLanguage = () => (i18n.isInitialized ? i18n.language : "zh-CN");

export function actionErrorMessage(error: unknown): string {
  if (i18n.isInitialized && isForkHistoryDeletionError(error)) {
    return i18n.t("errors.taskDeletionBlockedByForks", { ns: "common" });
  }
  const language = actionLanguage();
  return notificationGuidance(error, language) ?? displayError(error, language);
}

export function notifyActionError(error: unknown): void {
  if (error instanceof Error && "code" in error && error.code === ACP_PROJECT_CAPACITY) {
    notifyAcpProjectCapacity();
    return;
  }
  toast.error(actionErrorMessage(error));
}

export function notifyActionSuccess(message: string | { result: ActionResult }): void {
  toast.success(
    typeof message === "string"
      ? message
      : actionResults[message.result][actionLanguage().startsWith("en") ? 1 : 0],
  );
}

export function createActionMutationCache(): MutationCache {
  return new MutationCache({
    onError(error, _variables, _context, mutation) {
      recordInternalWarning("action_mutation_failed", error);
      const options = readNotificationOptions(mutation);
      if (options !== false && options?.error !== false) notifyActionError(error);
    },
    onSuccess(_data, variables, _context, mutation) {
      const options = readNotificationOptions(mutation);
      if (options === false || options?.successMessage === false) return;
      if (options?.successMessage !== undefined) {
        notifyActionSuccess(options.successMessage);
        return;
      }
      const result = mutationResult(mutation.options.mutationKey, variables);
      if (result) notifyActionSuccess({ result });
    },
  });
}
