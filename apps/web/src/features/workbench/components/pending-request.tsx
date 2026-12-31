import { usePendingRequestState } from "@codexly/client/runtime/use-task-runtime";
import { createPendingRequestViews } from "@codexly/ui/core/pending-request";
import { createAcpQuestionDismissals } from "@codexly/ui/core/acp-question-dismissals";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { useTranslation } from "../../../i18n/i18n.js";
import {
  notifyActionError,
  notifyActionSuccess,
} from "../../notifications/action-notifications.js";
function openExternalUrl(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}
export const acpQuestionDismissals = createAcpQuestionDismissals(
  (key) => window.localStorage.getItem(key),
  (key, value) => {
    window.localStorage.setItem(key, value);
  },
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
