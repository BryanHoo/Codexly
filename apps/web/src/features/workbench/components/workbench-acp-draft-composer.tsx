import { AgentQuotaControl } from "@codexly/ui/core/agent-quota-control";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { readSubmittedAcpSnapshot } from "@codexly/frontend-core/task-snapshot";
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
        engine: draft.engine,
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
        submit: async (input) => {
          const read = props.client.readTask;
          if (!read) throw new Error("ACP 任务读取端口不可用");
          // 收到回执即结束草稿提交。用户在读取快照期间切换聊天时，旧草稿也已清理。
          const result = await draft.submit(input, undefined, (delivery) =>
            props.client.submitTask(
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
            ),
          );
          const acpSnapshot = await readSubmittedAcpSnapshot(props.projectId, result.taskId, () =>
            read.call(props.client, props.projectId, result.taskId),
          );
          return acpSnapshot ? { ...result, acpSnapshot } : result;
        },
      }}
    />
  );
}
