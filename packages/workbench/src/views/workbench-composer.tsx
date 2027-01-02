import { Skeleton } from "@codexly/ui/core/skeleton";
import { useTranslation } from "react-i18next";
import { AgentLocaleProvider } from "@codexly/ui/agent/locale";
import { AccessContext } from "../access-context.js";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { lazy, Suspense, useCallback, useContext } from "react";
import type { WorkbenchComposerProps } from "../workbench-composer-contracts.js";
const AcpComposer = lazy(() =>
  import("./workbench-acp-composer.js").then((module) => ({
    default: module.WorkbenchAcpComposer,
  })),
);
const LegacyComposer = lazy(() =>
  import("./workbench-composer-base.js").then((module) => ({
    default: module.WorkbenchComposerBase,
  })),
);
const AcpDraftComposer = lazy(() =>
  import("./workbench-acp-draft-composer.js").then((module) => ({
    default: module.WorkbenchAcpDraftComposer,
  })),
);
export function WorkbenchComposer({
  showDeploymentHostAttachments,
  ...input
}: WorkbenchComposerProps) {
  const access = useContext(AccessContext);
  const server = useServerScope();
  const props = {
    ...input,
    showDeploymentHostAttachments:
      !!server || (showDeploymentHostAttachments ?? access?.status?.mode === "lan"),
  };
  const { t } = useTranslation("workbench");
  const { t: conversation } = useTranslation("conversation");
  const translate = useCallback(
    (key: string, values?: Record<string, unknown>) => conversation(key, values ?? {}),
    [conversation],
  );
  // 两种运行时按任务元数据分别加载，ACP 入口无需下载或查询旧引擎配置模块。
  return (
    <AgentLocaleProvider translate={translate}>
      <Suspense
        fallback={
          <div role="status" aria-busy="true" aria-label={t("composer.loading")}>
            <Skeleton className="h-24 rounded-panel" />
          </div>
        }
      >
        {props.taskId &&
        (props.capabilities?.runtime === "acp" ||
          props.runtime?.metadata?.runtime === "acp" ||
          props.runtime?.metadata?.acpSession) &&
        !props.onCaptureSubmission ? (
          <AcpComposer {...props} taskId={props.taskId} />
        ) : !props.taskId &&
          (props.scheduledCapture || props.capabilities?.runtime === "acp") &&
          !props.onCaptureSubmission ? (
          <AcpDraftComposer {...props} />
        ) : props.settings ? (
          <LegacyComposer {...props} settings={props.settings} />
        ) : (
          <Skeleton className="h-24 rounded-panel" />
        )}
      </Suspense>
    </AgentLocaleProvider>
  );
}
