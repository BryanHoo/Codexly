import type { ProjectRuntimeOptions } from "../use-project-runtime.js";
import { CodexlyMutationError } from "@codexly/client";
import type { ServerConnection } from "@codexly/protocol";
import { notifyAcpProjectCapacity } from "@codexly/ui/core/notifications";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useWorkbenchClient } from "../project-query-contracts.js";
import {
  createServerWorkspace,
  ServerWorkspace,
  type Session,
  type ServerStatus,
} from "./server-workspace.js";

import { ServerConnections, useServerList } from "./server-connections.js";
function ConnectionMonitor({
  server,
  revision,
  publish,
  taskNotifier,
}: Readonly<{
  taskNotifier: ProjectRuntimeOptions["taskNotifier"];
  server: ServerConnection;
  revision: string;
  publish: (id: string, session?: Session) => void;
}>) {
  const local = useWorkbenchClient();
  // 通知复用浏览器权限。重命名只改变后续通知标题，不能重建任务流。
  const name = useRef(server.name);
  name.current = server.name;
  const notifier = useMemo<ProjectRuntimeOptions["taskNotifier"]>(
    () =>
      taskNotifier && {
        requestPermission: () => taskNotifier.requestPermission(),
        notify: (projectId, event, title) => {
          taskNotifier.notify(projectId, event, `${name.current} · ${title}`);
        },
      },
    [taskNotifier],
  );
  const client = useMemo(() => {
    const target = local.forConnection(server.id);
    target.setProjectCapacityListener(notifyAcpProjectCapacity);
    return target;
  }, [local, server.id]);
  const [status, setStatus] = useState<ServerStatus>("connecting");
  const [attempt, setAttempt] = useState(0);
  const [workspace] = useState(createServerWorkspace);
  const [ready, setReady] = useState(false);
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
    if (!server.enabled || blocked) {
      setReady(false);
      return;
    }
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
      setReady(true);
      setStatus("online");
    }, disconnect);
    return () => {
      stopAuth();
      stop();
      controller.abort();
    };
  }, [client, server.enabled, server.address, attempt, blocked]);

  useLayoutEffect(() => {
    publish(server.id, {
      client,
      status: server.enabled ? status : "disabled",
      reconnect,
      workspace,
    });
    return () => {
      publish(server.id);
    };
  }, [server.id, server.enabled, client, status, reconnect, publish, workspace]);
  // 首次握手成功后才加载项目。网络闪断保留草稿与已读内容，主动断开和失去授权时清理。
  return ready && server.enabled && !blocked ? (
    <ServerWorkspace workspace={workspace} client={client} taskNotifier={notifier} />
  ) : null;
}

export function ServerConnectionsProvider({
  children,
  taskNotifier,
}: Readonly<{ children: ReactNode; taskNotifier: ProjectRuntimeOptions["taskNotifier"] }>) {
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
            taskNotifier={taskNotifier}
          />
        ))}
      {children}
    </ServerConnections>
  );
}
