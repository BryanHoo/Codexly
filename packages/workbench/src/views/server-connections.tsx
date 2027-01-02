import type { ServerConnectionChange } from "@codexly/protocol";
import { AcpComposerSettingsContext } from "@codexly/ui/core/acp-composer-settings";
import { EngineActivationContext, SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { ProjectTodoContext } from "@codexly/ui/core/project-todo-context";
import { ServerScopeContext } from "@codexly/ui/core/server-scope";
import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { AccessContext } from "../access-context.js";
import { useWorkbenchClient, WorkbenchClientContext } from "../project-query-contracts.js";
import {
  ProjectDataContext,
  ProjectActionsContext,
  ProjectRootSelectionContext,
  ProjectActivityContext,
} from "./project-context-state.js";
import type { WorkbenchServer, Session } from "./server-workspace.js";
import { i18n } from "../i18n.js";
import { serverStatus as en } from "../locales/en/server-status.js";
import { serverStatus as zh } from "../locales/zh-CN/server-status.js";

i18n.addResourceBundle("en", "settings", { serverStatus: en }, true);
i18n.addResourceBundle("zh-CN", "settings", { serverStatus: zh }, true);
export type { WorkbenchServer } from "./server-workspace.js";
const queryKey = ["server-connections"] as const;

export function useServerList() {
  const local = useWorkbenchClient();
  const cache = useQueryClient();
  const access = useContext(AccessContext);
  // 桌面私有通道没有浏览器登录上下文。Web 必须由实际入口明确声明能力。
  const available = !local.connectionId && (!access || access.status?.serverConnections === true);
  const { data, error, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => local.getServerConnections({ signal }),
    enabled: available,
    staleTime: Infinity,
  });
  const save = useCallback(
    async (revision: string, change: ServerConnectionChange) => {
      try {
        const next = await local.updateServerConnections(revision, change);
        await cache.cancelQueries({ queryKey });
        cache.setQueryData(queryKey, next);
      } catch (error) {
        // 处理另一窗口抢先保存以及本次写入回包丢失。读取最新列表，不自动重试含密钥的写入。
        void refetch();
        throw error;
      }
    },
    [local, cache, refetch],
  );
  const [sessions, setSessions] = useState<ReadonlyMap<string, Session>>(() => new Map());
  const publish = useCallback((id: string, session?: Session) => {
    setSessions((current) => {
      const next = new Map(current);
      if (session) next.set(id, session);
      else next.delete(id);
      return next;
    });
  }, []);
  const servers = useMemo(
    () =>
      available
        ? (data?.data.map((server) => ({ ...server, session: sessions.get(server.id) })) ?? [])
        : [],
    [data, available, sessions],
  );
  return useMemo(
    () => ({ available, servers, revision: data?.revision, error, refetch, save, publish }),
    [available, servers, data?.revision, error, refetch, save, publish],
  );
}

export const ServerConnections = createContext<ReturnType<typeof useServerList> | null>(null);
export function useServerConnections() {
  return useContext(ServerConnections);
}

type ServerScopeProps = Readonly<{
  server: WorkbenchServer;
  children: ReactNode;
  fallback?: ReactNode;
}>;

function ConnectedScope({
  server,
  workspace,
  children,
  fallback,
}: ServerScopeProps & { workspace: Session["workspace"] }) {
  const value = useStore(workspace);
  if (!value) return fallback;
  const { cache, data, actions, activity, roots, todos, engines } = value;
  return (
    <ServerScopeContext value={server}>
      <QueryClientContext value={cache}>
        <SelectedEnginesContext value={engines}>
          <EngineActivationContext value={undefined}>
            <AcpComposerSettingsContext value={undefined}>
              <WorkbenchClientContext value={data.client}>
                <ProjectDataContext value={data}>
                  <ProjectActionsContext value={actions}>
                    <ProjectRootSelectionContext value={roots}>
                      <ProjectActivityContext value={activity}>
                        <ProjectTodoContext value={todos}>{children}</ProjectTodoContext>
                      </ProjectActivityContext>
                    </ProjectRootSelectionContext>
                  </ProjectActionsContext>
                </ProjectDataContext>
              </WorkbenchClientContext>
            </AcpComposerSettingsContext>
          </EngineActivationContext>
        </SelectedEnginesContext>
      </QueryClientContext>
    </ServerScopeContext>
  );
}

export function ServerScope(props: ServerScopeProps) {
  const { server } = props;
  // 未配对或已移除的连接绝不回落到本机，即使本机恰好有同 ID 项目。
  if (!server.enabled || !server.session) return props.fallback;
  return <ConnectedScope key={server.id} {...props} workspace={server.session.workspace} />;
}
