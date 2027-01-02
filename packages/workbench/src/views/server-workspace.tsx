import type { ProjectRuntimeOptions } from "../use-project-runtime.js";
import type { CodexlyClient } from "@codexly/client";
import { forgetServerTaskRuntimes } from "@codexly/client/runtime/use-task-runtime";
import { isInstalledAcpAgent, type ServerConnection } from "@codexly/protocol";
import { useAcpStartupPreviews } from "@codexly/ui/core/acp-startup-previews";
import { useProjectTodoStore } from "@codexly/ui/core/project-todo-context";
import { QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createStore } from "zustand";
import { createWorkspaceQueryClient } from "../workspace-query-client.js";
import {
  useProjectData,
  useProjectActions,
  useProjectActivity,
  useProjectRootSelection,
} from "./project-context-state.js";
import { ProjectProvider } from "./project-provider.js";
import { ProjectTodoProvider } from "./project-todo-provider.js";

export type ServerStatus =
  "connecting" | "online" | "offline" | "unauthorized" | "disabled" | "changed";
export type Session = Readonly<{
  client: CodexlyClient;
  status: ServerStatus;
  reconnect: () => void;
  workspace: ReturnType<typeof createServerWorkspace>;
}>;
export type WorkbenchServer = ServerConnection & Readonly<{ session: Session | undefined }>;

function useWorkspaceSnapshot() {
  const cache = useQueryClient();
  const data = useProjectData();
  const actions = useProjectActions();
  const activity = useProjectActivity();
  const roots = useProjectRootSelection();
  const todos = useProjectTodoStore();
  const { client } = data;
  const { data: catalog } = useQuery({
    queryKey: ["acp-agent-catalog"],
    queryFn: async ({ signal }) => {
      const cached = await client.getAcpAgentCatalog({ signal, cached: true });
      if (cached.agents.some(isInstalledAcpAgent)) return cached;
      return client.getAcpAgentCatalog({ signal });
    },
    staleTime: Infinity,
  });
  const engines = useMemo(
    () =>
      catalog?.agents
        .filter((agent) => isInstalledAcpAgent(agent) && agent.enabled)
        .map((agent) => agent.engine) ?? [],
    [catalog],
  );
  useAcpStartupPreviews(client, engines);
  return useMemo(
    () => ({ cache, data, actions, activity, roots, todos, engines }),
    [cache, data, actions, activity, roots, todos, engines],
  );
}

// 每条直连只挂载一次运行时。左栏、分屏和聚合页面订阅同一份上下文，不复制数据或重复建立事件连接。
export function createServerWorkspace() {
  return createStore<ReturnType<typeof useWorkspaceSnapshot> | null>(() => null);
}
type Workspace = ReturnType<typeof createServerWorkspace>;
function PublishWorkspace({ workspace }: Readonly<{ workspace: Workspace }>) {
  const snapshot = useWorkspaceSnapshot();
  useLayoutEffect(() => {
    workspace.setState(snapshot, true);
  }, [workspace, snapshot]);
  useLayoutEffect(
    () => () => {
      workspace.setState(null, true);
    },
    [workspace],
  );
  return null;
}

export function ServerWorkspace({
  client,
  workspace,
  taskNotifier,
}: Readonly<{
  client: CodexlyClient;
  workspace: Workspace;
  taskNotifier: ProjectRuntimeOptions["taskNotifier"];
}>) {
  const [cache] = useState(createWorkspaceQueryClient);
  useEffect(
    () => () => {
      cache.clear();
      if (client.connectionId) forgetServerTaskRuntimes(client.connectionId);
    },
    [cache, client],
  );
  return (
    <QueryClientProvider client={cache}>
      <ProjectProvider client={client} {...(taskNotifier && { taskNotifier })}>
        <ProjectTodoProvider>
          <PublishWorkspace workspace={workspace} />
        </ProjectTodoProvider>
      </ProjectProvider>
    </QueryClientProvider>
  );
}
