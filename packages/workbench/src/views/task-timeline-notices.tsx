import {
  AcpSessionNoticeRow,
  createAcpNoticeDismissals,
} from "@codexly/ui/agent/acp-session-updates";
import { AlertTriangle, Info } from "lucide-react";

import i18n from "i18next";
import type { TaskNotice } from "@codexly/client/runtime/task-store";
import { notifyActionError } from "../action-notifications.js";

import {
  getDevicePreferenceStorage,
  persistDevicePreference,
} from "@codexly/frontend-core/device-preferences";

export const acpNoticeDismissals = createAcpNoticeDismissals(
  (key) => getDevicePreferenceStorage().getItem(key),
  persistDevicePreference,
);

// 持续的运行时诊断只在右栏展开。严格审核等需要及时告知用户的状态保留在回合内。
export function getTimelineNotices(notices: readonly TaskNotice[]) {
  return notices.filter((notice) => notice.payload.code !== "runtime_warning");
}

function TaskNoticeRow({ notice, projectId }: Readonly<{ notice: TaskNotice; projectId: string }>) {
  if (notice.payload.code === "acp_notice") {
    return (
      <AcpSessionNoticeRow
        title={notice.payload.message}
        description={notice.payload.description}
        severity={notice.payload.severity}
        dismissLabel={i18n.t("timeline.dismissNotice", { ns: "conversation" })}
        onDismiss={() => {
          void acpNoticeDismissals.dismiss(projectId, notice).catch(notifyActionError);
        }}
      />
    );
  }
  const isWarning = notice.payload.level === "warning";
  const message =
    notice.payload.code === "model_verification"
      ? i18n.t("timeline.notice.modelVerification", { ns: "conversation" })
      : notice.payload.code === "strict_review_required"
        ? i18n.t("timeline.notice.strictReviewRequired", { ns: "conversation" })
        : notice.payload.message;
  const title = i18n.t(`timeline.notice.${notice.payload.code}`, { ns: "conversation" });

  return (
    <div
      className={`flex items-start gap-2 border-l-2 px-3 py-2 text-label leading-5 ${
        isWarning ? "border-warning text-warning" : "border-separator-strong text-muted-foreground"
      }`}
      role={isWarning ? "alert" : "status"}
    >
      {isWarning ? (
        <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      ) : (
        <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      )}
      <div className="min-w-0">
        <p className="font-medium text-foreground">{title}</p>
        <p className="break-words">{message}</p>
      </div>
    </div>
  );
}

export function StoreTaskNoticeList({
  notices,
  projectId,
}: Readonly<{ notices: readonly TaskNotice[]; projectId: string }>) {
  return notices.map((notice) => (
    <TaskNoticeRow
      key={`${notice.sessionId}:${String(notice.sequence)}`}
      notice={notice}
      projectId={projectId}
    />
  ));
}
