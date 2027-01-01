import type { CodexlyClient } from "@codexly/client";
import { createPromptSkillContent } from "@codexly/frontend-core/prompt-content";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type Project,
  type ScheduledTaskSchedule,
} from "@codexly/protocol";
import type { AcpPlanPromptProps } from "@codexly/ui/core/acp-plan-contract";
import { AcpPlanWorkspace } from "@codexly/ui/core/acp-plan-workspace";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import "@codexly/ui/core/scheduled-tasks.css";
import { useCallback, useMemo, type ComponentType, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import type {
  WorkbenchComposerHandle,
  WorkbenchComposerProps,
} from "../workbench-composer-contracts.js";
import { AcpPlanScheduleFieldAdapter } from "./acp-plan-schedule-field.js";

type Workspace = ComponentProps<typeof AcpPlanWorkspace>;
type PlanContext = Readonly<{
  client: Workspace["client"] &
    WorkbenchComposerProps["client"] &
    Pick<CodexlyClient, "previewScheduledTask">;
  capabilities: WorkbenchComposerProps["capabilities"];
  projects: readonly Project[];
  projectName: string;
  projectRoots: WorkbenchComposerProps["projectRoots"];
  selectedRootId: string | undefined;
  projectFolderOpenDisabled: boolean;
  openProjectFolder: () => void;
  navigate: Workspace["navigate"];
}>;
export function ScheduledTasksContainer({
  context,
  projectId,
  Composer,
}: Readonly<{
  context: PlanContext;
  projectId: string;
  Composer: ComponentType<WorkbenchComposerProps>;
}>) {
  const { i18n, t } = useTranslation("workbench");
  const { client } = context;
  const preview = useCallback(
    (schedule: ScheduledTaskSchedule) => client.previewScheduledTask(schedule),
    [client],
  );
  if (!context.capabilities) return <LoadingSkeleton label={t("scheduledTasks.loading")} />;
  return (
    <AcpPlanWorkspace
      client={client}
      projectId={projectId}
      projects={context.projects}
      language={i18n.resolvedLanguage ?? "zh-CN"}
      ScheduleField={AcpPlanScheduleFieldAdapter}
      preview={preview}
      renderPrompt={(prompt) => (
        <AcpPlanPromptComposer
          key={prompt.id}
          currentProjectId={projectId}
          context={context}
          Composer={Composer}
          {...prompt}
        />
      )}
      runUnavailable={t("scheduledTasks.runUnavailable")}
      navigate={context.navigate}
    />
  );
}

const noop = () => undefined;

/** 复用中栏输入框，平台环境由工作台提供，提交由计划事务接管。 */
function AcpPlanPromptComposer({
  context,
  Composer: WorkbenchComposer,
  currentProjectId,
  ...props
}: AcpPlanPromptProps & {
  context: PlanContext;
  Composer: ComponentType<WorkbenchComposerProps>;
  currentProjectId: string;
}) {
  const initialDraft = useMemo(
    () => ({
      content: createPromptSkillContent(props.prompt.text),
      attachments: props.attachments.map((attachment) => ({
        ...attachment,
        attachment,
        previewUrl: "",
        source: "host" as const,
      })),
    }),
    [props.prompt, props.attachments],
  );
  const project = context.projects.find((item) => item.id === props.projectId);
  const current = currentProjectId === props.projectId;
  const roots = (current ? context.projectRoots : project?.roots) ?? [];
  const root = roots.find((item) => item.id === (current ? context.selectedRootId : roots[0]?.id));
  const ref = useCallback(
    (handle: WorkbenchComposerHandle | null) => {
      props.composerRef.current = handle;
    },
    [props.composerRef],
  );
  return (
    <WorkbenchComposer
      capabilities={context.capabilities}
      client={context.client}
      composerRef={ref}
      composerDraftId={`scheduled:${props.id}`}
      captureSubmitVisible={false}
      footerVisible={false}
      initialDraft={initialDraft}
      models={[]}
      modelsError={null}
      modelsPending={false}
      fastModeAvailable={false}
      fastModeDefault={false}
      followUpBehavior="queue"
      settings={undefined}
      skills={[]}
      projectId={props.projectId}
      projectName={project?.name ?? (current ? context.projectName : "")}
      projectPath={root?.path ?? ""}
      projectPathOpenDisabled={!current || context.projectFolderOpenDisabled}
      projectRoots={roots}
      projectToolsEnabled={props.projectId !== TEMPORARY_TASK_SCOPE_ID}
      selectedProjectRootId={root?.id ?? ""}
      onOpenProjectPath={current ? context.openProjectFolder : noop}
      onProjectRootChange={noop}
      onFastModeChange={noop}
      onSettingsChange={noop}
      onTaskStarted={noop}
      scheduledCapture={{ initialConfig: props.initialConfig, onCapture: props.onCapture }}
      onInputStateChange={props.onInputStateChange}
      onSubmissionStateChange={props.onSubmissionStateChange}
    />
  );
}
