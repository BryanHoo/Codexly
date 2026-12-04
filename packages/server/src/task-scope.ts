import { listLocalTasks, type ListAgentTasksInput } from "@codexly/core";
import type { ServerRouteContext } from "./routes/context.js";
import type {
  AgentProvider,
  AgentRuntimeProvider,
  AgentTaskScope,
  ProjectRepository,
} from "@codexly/core";
import { TEMPORARY_TASK_SCOPE_ID } from "@codexly/protocol";

export type ResolvedTaskScope = Readonly<{
  provider: AgentProvider;
  scope: AgentTaskScope;
}>;

export async function resolveTaskScope(
  projectId: string,
  options: Readonly<{
    projectRepository: ProjectRepository;
    provider: AgentRuntimeProvider;
    standaloneCwd: string;
  }>,
): Promise<ResolvedTaskScope | undefined> {
  if (projectId === TEMPORARY_TASK_SCOPE_ID) {
    return {
      provider: options.provider.forTemporary(options.standaloneCwd),
      scope: {
        id: TEMPORARY_TASK_SCOPE_ID,
        kind: "temporary",
        rootPath: options.standaloneCwd,
        runtimeWorkspaceRoots: [options.standaloneCwd],
      },
    };
  }

  const project = await options.projectRepository.read(projectId);
  if (project === undefined) return undefined;
  const primaryRoot = project.roots[0];
  if (primaryRoot === undefined) return undefined;
  return {
    provider: options.provider.forProject(project),
    scope: {
      id: project.id,
      kind: "project",
      rootPath: primaryRoot.path,
      runtimeWorkspaceRoots: project.roots.map((root) => root.path),
    },
  };
}

export async function resolveProjectTaskReader(
  ctx: Pick<ServerRouteContext, "localCatalogStore" | "projectRepository" | "getProjectContext">,
  projectId: string,
): Promise<Pick<AgentProvider, "listTasks"> | undefined> {
  const store = ctx.localCatalogStore;
  if (store === undefined) return (await ctx.getProjectContext(projectId))?.provider;
  // 目录读取仍校验项目归属，但无需订阅事件或延长项目运行时的空闲期。
  const catalogId = projectId === TEMPORARY_TASK_SCOPE_ID ? null : projectId;
  if (catalogId !== null && !(await ctx.projectRepository.read(catalogId))?.roots[0])
    return undefined;
  return { listTasks: (input?: ListAgentTasksInput) => listLocalTasks(store, catalogId, input) };
}
