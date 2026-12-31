import { AgentQuotaControl } from "@codexly/ui/core/agent-quota-control";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { startAcpTask } from "@codexly/frontend-core/task-submission";
import { getCurrentLanguage, useTranslation } from "../../../i18n/i18n.js";
import { WorkbenchComposerBase } from "./workbench-composer-base.js";
import type { WorkbenchComposerProps } from "@codexly/workbench/workbench-composer-contracts";

export function WorkbenchAcpDraftComposer(props: WorkbenchComposerProps) {
  const { t } = useTranslation("workbench");
  const capture = props.scheduledCapture;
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
        stop: props.client.stopAcpSubmission?.bind(props.client, props.projectId),
        submit: (input, key, stop) =>
          startAcpTask(props.client, {
            configure: draft.submit,
            engine: draft.engine,
            projectId: props.projectId,
            ...(props.projectPath ? { workspacePath: props.projectPath } : {}),
            ...(props.onTaskCreated ? { onTaskCreated: props.onTaskCreated } : {}),
            input,
            idempotencyKey: key,
            stop,
          }),
      }}
    />
  );
}
