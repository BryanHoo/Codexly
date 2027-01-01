import { usePendingRequestState } from "@codexly/client/runtime/use-task-runtime";
import { createPendingRequestViews } from "@codexly/ui/core/pending-request";
import { createAcpQuestionDismissals } from "@codexly/ui/core/acp-question-dismissals";
import { LazyMessageResponse } from "./lazy-message-response.js";
import { useTranslation } from "react-i18next";
import { notifyActionError, notifyActionSuccess } from "../action-notifications.js";
import { openExternalUrl } from "@codexly/frontend-core/external-url";
import {
  getDevicePreferenceStorage,
  persistDevicePreference,
} from "@codexly/frontend-core/device-preferences";

export const acpQuestionDismissals = createAcpQuestionDismissals(
  (key) => getDevicePreferenceStorage().getItem(key),
  persistDevicePreference,
);

export {
  resolvePendingRequestAttempt,
  type PendingRequestResolution,
} from "@codexly/ui/core/pending-request";
export const { PendingRequestCard, StorePendingRequestList, PendingRequestDock } =
  createPendingRequestViews(usePendingRequestState, function useActions() {
    const { t } = useTranslation(["workbench", "conversation"]);
    const { t: qt } = useTranslation("conversation");
    return {
      t: (key, values) => t(key, values ?? {}),
      qt: (key, values) => qt(key, values ?? {}),
      notifyActionError,
      notifyActionSuccess,
      openExternalUrl,
      acpQuestionDismissals,
      LazyMessageResponse,
    };
  });
