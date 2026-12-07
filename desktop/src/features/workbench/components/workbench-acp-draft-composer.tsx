import { useMemo } from "react";
import { AgentQuotaControl } from "@codexly/ui/core/agent-quota-control";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { readSubmittedAcpSnapshot } from "@codexly/frontend-core/task-snapshot";
import { createAcpComposerQueueClient } from "../../../platform/tauri/acp-composer-client.js";
import { getCurrentLanguage, useTranslation } from "../../../i18n/i18n.js";
import { WorkbenchComposerBase } from "./workbench-composer-base.js";
import type { WorkbenchComposerProps } from "./workbench-composer-contracts.js";

export function WorkbenchAcpDraftComposer(props: WorkbenchComposerProps) {
  const { t } = useTranslation("workbench");
  const capture = props.scheduledCapture;
  const queueClient = useMemo(() => createAcpComposerQueueClient(props.client), [props.client]);
  const draft = useAcpDraftComposer({
    client: props.client,
    projectId: props.projectId,
    workspace: props.projectPath,
    ...(props.composerDraftId ? { draftId: props.composerDraftId } : {}),
    ...(capture?.initialConfig.engine ? { initialEngine: capture.initialConfig.engine } : props.initialEngine ? { initialEngine: props.initialEngine } : {}),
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
        ...(capture ? {
          capture: (input, attachments) => capture.onCapture(input, attachments, draft.engine, draft.preview.values),
          captureConfigChanged: !draft.isPending && (
            (capture.initialConfig.engine !== undefined && capture.initialConfig.engine !== draft.engine) ||
            JSON.stringify(capture.initialConfig.values) !== JSON.stringify(draft.preview.values)
          ),
        } : {}),
        controls: draft.controls,
        leadingControls: draft.leadingControls,
        quotaControl: <AgentQuotaControl engine={draft.engine} client={props.client} language={getCurrentLanguage()} />,
        trailingControls: draft.trailingControls,
        isBusy: draft.isBusy,
        queueClient,
        submit: async (input, key) => {
          const create = props.client.createAcpTask,
            send = props.client.startConfiguredAcpPrompt,
            read = props.client.getAcpTask;
          if (!create || !send || !read) throw new Error("ACP 新建任务端口不可用");
          // 回执到达即释放草稿的发送锁，快照只用于接管显示。
          const result = await draft.submit(async (overrides) => {
            // 创建任务和首发沿用本次发送的键，两个端口各自记录结果。
            const task = await create.call(props.client, props.projectId, draft.engine, {
              idempotencyKey: key,
              ...(props.projectId !== "temporary" && props.projectPath
                ? { workspacePath: props.projectPath }
                : {}),
            });
            const turn = await send.call(
              props.client,
              props.projectId,
              task.id,
              input,
              key,
              undefined,
              undefined,
              undefined,
              Object.keys(overrides).length ? overrides : undefined,
            );
            return { createdTask: task, turn };
          });
          const taskId = result.createdTask.id;
          const acpSnapshot = await readSubmittedAcpSnapshot(props.projectId, taskId, () =>
            read.call(props.client, props.projectId, taskId),
          );
          return acpSnapshot ? { ...result, checkpoint: acpSnapshot.checkpoint, acpSnapshot } : result;
        },
        interrupt: (taskId, turnId) => {
          const cancel = props.client.interruptAcpTurn;
          if (!cancel) return Promise.reject(new Error("ACP 取消端口不可用"));
          return cancel.call(props.client, props.projectId, taskId, turnId);
        },
      }}
    />
  );
}
