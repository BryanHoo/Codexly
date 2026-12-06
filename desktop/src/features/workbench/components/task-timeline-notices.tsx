import { AcpSessionNoticeRow, createAcpNoticeDismissals } from "@codexly/ui/agent/acp-session-updates";
import { Info } from "lucide-react";
import { i18n } from "../../../i18n/i18n.js";
import { appPreferenceStorage, persistAppPreference } from "../../../platform/tauri/app-storage.js";
import type { TaskNotice } from "../../conversation/runtime/task-store.js";
import { notifyActionError } from "../../notifications/action-notifications.js";

export const acpNoticeDismissals = createAcpNoticeDismissals(
  (key) => appPreferenceStorage.getItem(key),
  persistAppPreference,
);

export function getTimelineNotices(notices: readonly TaskNotice[]): readonly TaskNotice[] {
  return notices.filter(
    (notice) => notice.payload.level !== "warning" && notice.payload.code !== "runtime_warning",
  );
}

export function StoreTaskInfoNotices({ notices, projectId }: Readonly<{ notices: readonly TaskNotice[]; projectId: string }>) {
  return notices.map((notice) => notice.payload.code === "acp_notice" ? (
    <AcpSessionNoticeRow
      key={`${notice.sessionId}:${String(notice.sequence)}`}
      title={notice.payload.message}
      description={notice.payload.description}
      severity={notice.payload.severity}
      dismissLabel={i18n.t("timeline.dismissNotice", { ns: "conversation" })}
      onDismiss={() => { void acpNoticeDismissals.dismiss(projectId, notice).catch(notifyActionError); }}
    />
  ) : (
    <div
      className="flex items-start gap-2 border-l-2 border-separator-strong px-3 py-2 text-label leading-5 text-muted-foreground"
      key={`${notice.sessionId}:${String(notice.sequence)}`}
      role="status"
    >
      <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">
        <p className="font-medium text-foreground">
          {i18n.t(`timeline.notice.${notice.payload.code}`, { ns: "conversation" })}
        </p>
        <p className="break-words">{notice.payload.message}</p>
      </div>
    </div>
  ));
}
