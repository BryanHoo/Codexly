import { useEffect, useRef } from "react";
import { errorGuidance } from "@codexly/frontend-core/action-feedback";
import { i18n } from "@codexly/workbench/i18n";
import { notifyActionError } from "@codexly/workbench/action-notifications";

export function useActionErrorToast(error: Error | null, message: string) {
  const notified = useRef(false);
  useEffect(() => {
    if (error === null) {
      notified.current = false;
      return;
    }
    // 轮询持续失败时只提示一次，成功恢复后下一次失败仍会提示。
    if (notified.current) return;
    notified.current = true;
    notifyActionError(errorGuidance(error, i18n.language) ?? message);
  }, [error, message]);
}
