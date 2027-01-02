import {
  getTaskRoute,
  parseProjectRouteId,
  projectRouteId,
  requestSplitTaskNavigation,
} from "@codexly/frontend-core/split-task-navigation";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { useAcpPlanList } from "@codexly/ui/core/acp-plan-list";
import { useQueryClient } from "@tanstack/react-query";
import { ServerScope, useServerConnections } from "./server-connections.js";
import { useServerSources, usePublishSource, type PublishSource } from "./server-sources.js";
import { useProjectData } from "./project-context-state.js";
import type { CodexlyClient } from "@codexly/client";
import { createPromptSkillContent } from "@codexly/frontend-core/prompt-content";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type Project,
  type ScheduledTaskSchedule,
} from "@codexly/protocol";
import type { AcpPlanPromptProps } from "@codexly/ui/core/acp-plan-contract";
import { AcpPlanWorkspace, type AcpPlanSource } from "@codexly/ui/core/acp-plan-workspace";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import "@codexly/ui/core/scheduled-tasks.css";
import { useCallback, useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import type {
  WorkbenchComposerHandle,
  WorkbenchComposerProps,
} from "../workbench-composer-contracts.js";
import { AcpPlanScheduleFieldAdapter } from "./acp-plan-schedule-field.js";

type PlanContext = Readonly<{
  client: AcpPlanSource["client"] &
    WorkbenchComposerProps["client"] &
    Pick<CodexlyClient, "previewScheduledTask" | "readNavigableTask">;
  capabilities: WorkbenchComposerProps["capabilities"];
  projects: readonly Project[];
  projectName: string;
  projectRoots: WorkbenchComposerProps["projectRoots"];
  selectedRootId: string | undefined;
  projectFolderOpenDisabled: boolean;
  openProjectFolder: () => void;
  navigate: (route: ReturnType<typeof getTaskRoute>) => Promise<void>;
}>;
type PlanSourceData = Omit<AcpPlanSource, "id" | "name" | "connectionId">;
type PlanSourceProps = Readonly<{
  context: PlanContext;
  projectId: string;
  Composer: ComponentType<WorkbenchComposerProps>;
  language: string;
  publish: PublishSource<PlanSourceData>;
}>;

function PlanSource({ context, projectId, Composer, language, publish }: PlanSourceProps) {
  const cache = useQueryClient();
  const { client, projects, navigate } = context;
  const { t } = useTranslation("workbench");
  const connectionId = useServerScope()?.id;
  const onOpenTask = useCallback<AcpPlanSource["onOpenTask"]>(
    async (runProjectId, taskId, signal) => {
      const { task } = await client.readNavigableTask(runProjectId, taskId, { signal });
      // 历史记录的读取和缓存只属于原服务器，关闭计划后的迟到结果不能触发跨工作台跳转。
      if (signal.aborted) return;
      if (task === null) throw new Error(t("scheduledTasks.runUnavailable"));
      cache.setQueryData(["projects", runProjectId, "tasks", taskId], task);
      const route = projectRouteId(runProjectId, connectionId);
      if (!requestSplitTaskNavigation({ projectId: route, taskId }))
        await navigate(getTaskRoute(route, taskId));
    },
    [cache, client, connectionId, navigate, t],
  );
  const result = useAcpPlanList(client, language);
  const preview = useCallback(
    (schedule: ScheduledTaskSchedule) => client.previewScheduledTask(schedule),
    [client],
  );
  const renderPrompt = useCallback(
    (prompt: AcpPlanPromptProps) => (
      <AcpPlanPromptComposer
        key={prompt.id}
        currentProjectId={projectId}
        context={context}
        Composer={Composer}
        {...prompt}
      />
    ),
    [projectId, context, Composer],
  );
  usePublishSource(publish, {
    ...result,
    onOpenTask,
    client,
    projects,
    projectId,
    preview,
    renderPrompt,
  });
  return null;
}

function RemotePlanSource(props: PlanSourceProps) {
  const { client, capabilities, projects } = useProjectData();
  const { navigate } = props.context;
  const context = useMemo<PlanContext>(() => {
    const project = projects.find((item) => item.id === props.projectId);
    return {
      client,
      capabilities,
      projects,
      navigate,
      projectName: project?.name ?? "",
      projectRoots: project?.roots ?? [],
      selectedRootId: project?.roots[0]?.id,
      projectFolderOpenDisabled: true,
      openProjectFolder: noop,
    };
  }, [client, capabilities, projects, navigate, props.projectId]);
  return capabilities ? <PlanSource {...props} context={context} /> : null;
}

function ScopedPlanSource(props: PlanSourceProps) {
  const server = useServerScope();
  const route = parseProjectRouteId(props.projectId);
  // 其他主机没有当前项目的目录授权，新计划默认从自己的普通聊天开始，项目选择器只列自己的项目。
  const projectId = server?.id === route.connectionId ? route.projectId : TEMPORARY_TASK_SCOPE_ID;
  return server ? (
    <RemotePlanSource {...props} projectId={projectId} />
  ) : (
    <PlanSource {...props} projectId={projectId} />
  );
}

export function ScheduledTasksContainer(
  props: Pick<PlanSourceProps, "context" | "projectId" | "Composer">,
) {
  const { i18n, t } = useTranslation("workbench");
  const language = i18n.resolvedLanguage ?? "zh-CN";
  const sources = useServerSources<PlanSourceData>();
  const connections = useServerConnections();
  if (!props.context.capabilities) return <LoadingSkeleton label={t("scheduledTasks.loading")} />;
  return (
    <>
      {sources.render(
        <ScopedPlanSource {...props} language={language} publish={sources.publish} />,
      )}
      <AcpPlanWorkspace
        sources={sources.values.map(({ id, name, connectionId, value }) => ({
          ...value,
          id,
          name,
          connectionId,
        }))}
        serverFilter={sources.filter()}
        chooseSource={sources.multiple && sources.selection === "all"}
        renderInSource={(connectionId, children) => {
          if (!connectionId) return children;
          const server = connections?.servers.find((item) => item.id === connectionId);
          const unavailable = (
            <div className="scheduled-task-welcome" role="status">
              {t("serverStatus.unavailable", { ns: "settings" })}
            </div>
          );
          return server ? (
            <ServerScope key={server.id} server={server} fallback={unavailable}>
              {children}
            </ServerScope>
          ) : (
            unavailable
          );
        }}
        language={language}
        ScheduleField={AcpPlanScheduleFieldAdapter}
      />
    </>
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
