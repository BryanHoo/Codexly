import { AgentQuotaControl } from "@codexly/ui/core/agent-quota-control";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { getCurrentLanguage, useTranslation } from "../../../i18n/i18n.js";
import { WorkbenchComposerBase } from "./workbench-composer-base.js";
import type { WorkbenchComposerProps } from "./workbench-composer-contracts.js";

export function WorkbenchAcpDraftComposer(props: WorkbenchComposerProps) {
  const { t } = useTranslation("workbench");
  const capture = props.scheduledCapture;
  const workspacePath =
    props.projectId !== "temporary" && props.projectPath ? props.projectPath : undefined;
  const draft = useAcpDraftComposer({
    client: props.client,
    projectId: props.projectId,
    workspace: props.projectPath,
    ...(props.composerDraftId ? { draftId: props.composerDraftId } : {}),
    ...(capture?.initialConfig.engine
      ? { initialEngine: capture.initialConfig.engine }
      : props.initialEngine
        ? { initialEngine: props.initialEngine }
        : {}),
    ...(capture ? { planConfig: capture.initialConfig } : {}),
    configurationLabel: t("composer.settingsTitle"),
    engineLabel: t("engine.select"),
    retryLabel: t("actions.retry"),
    language: getCurrentLanguage(),
  });
  return (
    <WorkbenchComposerBase
      {...props}
      models={[]}
      modelsPending={false}
      modelsError={null}
      fastModeAvailable={false}
      settings={undefined}
      acp={{
        availableCommands: draft.preview.availableCommands ?? [],
        configOptions: draft.preview.configOptions,
        ...(capture
          ? {
              capture: (input, attachments) =>
                capture.onCapture(input, attachments, draft.engine, draft.preview.values),
              captureConfigChanged:
                !draft.isPending &&
                ((capture.initialConfig.engine !== undefined &&
                  capture.initialConfig.engine !== draft.engine) ||
                  JSON.stringify(capture.initialConfig.values) !==
                    JSON.stringify(draft.preview.values)),
            }
          : {}),
        controls: draft.controls,
        leadingControls: draft.leadingControls,
        quotaControl: (
          <AgentQuotaControl
            engine={draft.engine}
            client={props.client}
            language={getCurrentLanguage()}
          />
        ),
        trailingControls: draft.trailingControls,
        isBusy: draft.isBusy,
        submit: (input) =>
          draft.submit(input, undefined, async (delivery) => {
            const read = props.client.readTask;
            if (!read) throw new Error("ACP 任务读取端口不可用");
            const result = await props.client.submitTask(
              props.projectId,
              {
                type: "acp-prompt",
                engine: draft.engine,
                input,
                ...(delivery.overrides
                  ? {
                      initialConfig: null,
                      ...(delivery.values && Object.keys(delivery.values).length
                        ? { configOverrides: delivery.values }
                        : {}),
                    }
                  : { initialConfig: delivery.values }),
                ...(workspacePath === undefined ? {} : { workspacePath }),
                ...(delivery.recoveryKey ? { recoveryKey: delivery.recoveryKey } : {}),
              },
              { idempotencyKey: delivery.key },
            );
            // 正文与 checkpoint 必须来自同一次读取；失败保留原提交身份以安全重试。
            const response = await read.call(props.client, props.projectId, result.taskId);
            const snapshot = response.snapshot;
            if (
              snapshot.runtime !== "acp" ||
              snapshot.id !== result.taskId ||
              snapshot.projectId !== props.projectId
            )
              throw new Error("ACP 任务快照归属不匹配");
            return { ...result, acpSnapshot: { ...response, snapshot } };
          }),
      }}
    />
  );
}
