import { CodexlyMutationError, type CodexlyClient } from "@codexly/client";
import type { ServerConnection, ServerConnectionChange } from "@codexly/protocol";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { AccessContext } from "../access-context.js";
import { useWorkbenchClient } from "../project-query-contracts.js";

export type ServerStatus =
  "connecting" | "online" | "offline" | "unauthorized" | "disabled" | "changed";
type Session = Readonly<{ client: CodexlyClient; status: ServerStatus; reconnect: () => void }>;
export type WorkbenchServer = ServerConnection & Readonly<{ session: Session | undefined }>;
const queryKey = ["server-connections"] as const;

function ConnectionMonitor({
  server,
  revision,
  publish,
}: Readonly<{
  server: ServerConnection;
  revision: string;
  publish: (id: string, session?: Session) => void;
}>) {
  const local = useWorkbenchClient();
  const client = useMemo(() => {
    const target = local.forConnection(server.id);
    target.setProjectCapacityListener(notifyAcpProjectCapacity);
    return target;
  }, [local, server.id]);
  const [status, setStatus] = useState<ServerStatus>("connecting");
  const [attempt, setAttempt] = useState(0);
  const [blockedAt, setBlockedAt] = useState<string>();
  const blocked = blockedAt === revision;
  const block = useEffectEvent((reason: "unauthorized" | "changed") => {
    setBlockedAt(revision);
    setStatus(reason);
  });
  const reconnect = useCallback(() => {
    setBlockedAt(undefined);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!server.enabled || blocked) return;
    const controller = new AbortController();
    const { signal } = controller;
    setStatus("connecting");
    let checking = false;
    let online = false;
    // 复用工作台变更流的退避和心跳。浏览器不提供握手失败的 HTTP 状态，只在断线后核对授权。
    const disconnect = (code: number) => {
      online = false;
      if (code === 1008) {
        block("unauthorized");
        return;
      }
      setStatus("offline");
      if (checking) return;
      checking = true;
      void client
        .getAccessStatus({ signal })
        .then(
          (access) => {
            if (!signal.aborted && !online && !access.authenticated) block("unauthorized");
          },
          (error: unknown) => {
            if (
              !signal.aborted &&
              !online &&
              error instanceof CodexlyMutationError &&
              error.code === "CONNECTION_IDENTITY_CHANGED"
            )
              block("changed");
          },
        )
        .finally(() => {
          checking = false;
        });
    };
    const stopAuth = client.subscribeUnauthorized(() => {
      block("unauthorized");
    });
    const stop = client.subscribeWorkbenchChanges((change) => {
      if (change.type !== "workbench.ready") return;
      online = true;
      setStatus("online");
    }, disconnect);
    return () => {
      stopAuth();
      stop();
      controller.abort();
    };
  }, [client, server.enabled, server.address, attempt, blocked]);

  useLayoutEffect(() => {
    publish(server.id, { client, status: server.enabled ? status : "disabled", reconnect });
    return () => {
      publish(server.id);
    };
  }, [server.id, server.enabled, client, status, reconnect, publish]);
  return null;
}

function useServerList() {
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

const ServerConnections = createContext<ReturnType<typeof useServerList> | null>(null);
export function useServerConnections() {
  return useContext(ServerConnections);
}

export function ServerConnectionsProvider({ children }: Readonly<{ children: ReactNode }>) {
  const value = useServerList();
  const { servers, revision, publish } = value;
  return (
    <ServerConnections value={value}>
      {revision &&
        servers.map((server) => (
          <ConnectionMonitor
            key={server.id}
            server={server}
            revision={revision}
            publish={publish}
          />
        ))}
      {children}
    </ServerConnections>
  );
}
