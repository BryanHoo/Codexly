import { writeDeferredClipboardText } from "@codexly/frontend-core/clipboard";
import { toast } from "@codexly/ui/core/notifications";
import type { CodexlyClient } from "@codexly/client";
import i18n from "i18next";

export type TaskSessionClient = Pick<CodexlyClient, "readTaskSessionId">;

export function copyTaskSessionId(
  client: TaskSessionClient,
  projectId: string,
  taskId: string,
): void {
  const binding = client.readTaskSessionId(projectId, taskId);
  const labels = {
    unavailable: i18n.t("sidebar.taskSessionIdUnavailable", { ns: "workbench" }),
    failed: i18n.t("sidebar.copyTaskSessionIdFailed", { ns: "workbench" }),
  };
  const noSession = new Error(labels.unavailable);
  const text = binding.then(({ sessionId }) => {
    if (sessionId === null) throw noSession;
    return sessionId;
  });
  void writeDeferredClipboardText(text).catch((error: unknown) => {
    if (error === noSession) toast.info(labels.unavailable);
    else toast.error(labels.failed);
  });
}
