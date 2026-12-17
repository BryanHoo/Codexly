import { actionResults, displayError, notificationGuidance, mutationResult, type ActionResult } from "@codexly/frontend-core/action-feedback";
import { ACP_PROJECT_CAPACITY, MAX_AGENT_FILE_BYTES, MAX_AGENT_IMAGE_BYTES } from "@codexly/protocol";
import { isForkHistoryDeletionError } from "@codexly/frontend-core/task-deletion-error";
import { MutationCache } from "@tanstack/react-query";
import { notifyAcpProjectCapacity, toast } from "@codexly/ui/core/notifications";

import { i18n } from "../../i18n/i18n.js";
import { recordInternalWarning } from "./internal-diagnostics.js";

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

export function actionErrorMessage(error: unknown): string {
  if (isForkHistoryDeletionError(error)) {
    return i18n.t("errors.taskDeletionBlockedByForks", { ns: "common" });
  }
  if (error instanceof Error && "code" in error) {
    switch (error.code) {
      case "FILE_OPEN_TARGET_UNAVAILABLE":
        return i18n.t("errors.fileOpenTargetUnavailable", { ns: "common" });
      case "FILE_OPEN_APPLICATION_FAILED":
        return i18n.t("errors.fileOpenApplicationFailed", { ns: "common" });
      case "ATTACHMENT_TOO_LARGE":
        return i18n.t("errors.attachmentTooLarge", {
          ns: "common",
          fileMiB: MAX_AGENT_FILE_BYTES / 1024 ** 2,
          imageMiB: MAX_AGENT_IMAGE_BYTES / 1024 ** 2,
        });
      case "GIT_NOT_FOUND":
        return i18n.t("errors.gitNotFound", { ns: "common" });
      case "GIT_LOCAL_CHANGES_OVERWRITTEN":
        return i18n.t("errors.gitLocalChangesOverwritten", { ns: "common" });
      case "GIT_OUTPUT_TOO_LARGE":
      case "GIT_STATUS_TOO_LARGE":
        return i18n.t("errors.gitStatusTooLarge", { ns: "common" });
      case "SNAPSHOT_MISMATCH":
        return i18n.t("errors.gitSnapshotChanged", { ns: "common" });
      case "INVALID_BRANCH":
        return i18n.t("errors.gitInvalidBranch", { ns: "common" });
      case "GIT_PATH_ENCODING_UNSUPPORTED":
        return i18n.t("errors.gitPathEncodingUnsupported", { ns: "common" });
      case "GIT_REPOSITORY_UNAVAILABLE":
        return i18n.t("errors.gitRepositoryUnavailable", { ns: "common" });
      case "GIT_OUTPUT_INVALID":
      case "GIT_COMMAND_FAILED":
        return i18n.t("errors.gitCommandFailed", { ns: "common" });
    }
  }
  return displayError(error, i18n.language);
}

export function notifyActionError(error: unknown): void {
  if (error instanceof Error && "code" in error && error.code === ACP_PROJECT_CAPACITY) {
    notifyAcpProjectCapacity();
    return;
  }
  toast.error(notificationGuidance(error, i18n.language) ?? actionErrorMessage(error));
}

export function notifyActionSuccess(message: string | { result: ActionResult }): void {
  toast.success(typeof message === "string" ? message : actionResults[message.result][i18n.language.startsWith("en") ? 1 : 0]);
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
