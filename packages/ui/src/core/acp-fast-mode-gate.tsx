import { canShowAcpFastMode } from "@codexly/frontend-core/acp-config-visibility";
import { useContext, type ReactNode } from "react";
import { AcpStartupCacheContext, acpSettingsSnapshotKey } from "./acp-preview-cache.js";
import { useQuery } from "@tanstack/react-query";
import type { AcpAgentProfile, AcpSettingsSnapshot, AgentEngine } from "@codexly/protocol";
import { useSelectedEngines } from "./engine-selection.js";

export interface AcpProfileClient {
  getAcpSettingsSnapshot?: (
    engine: AgentEngine,
    options?: { signal?: AbortSignal },
  ) => Promise<AcpSettingsSnapshot | null>;
  getAcpAgent?: (
    engine: AgentEngine,
    options?: { signal?: AbortSignal },
  ) => Promise<AcpAgentProfile>;
}
/** 只在 Agent 公布快速模式且存在身份端口时挂载查询，复用设置页缓存，不探测其他引擎。 */
export function AcpFastModeGate({
  engine,
  client,
  children,
}: Readonly<{
  engine?: AgentEngine | undefined;
  client?: AcpProfileClient | undefined;
  children: ReactNode;
}>) {
  if (engine !== "codex" || !client?.getAcpAgent) return null;
  return (
    <AcpProfileGate engine={engine} client={client} visible={canShowAcpFastMode}>
      {children}
    </AcpProfileGate>
  );
}

/** 额度和快速模式共享设置页的身份快照；自定义 API 优先于 CLI 中保留的账号登录。 */
export function AcpProfileGate({
  engine,
  client,
  children,
  visible,
}: {
  engine: AgentEngine;
  client: AcpProfileClient;
  visible: (profile: AcpAgentProfile) => boolean;
  children: ReactNode | ((profile: AcpAgentProfile, updatedAt: number) => ReactNode);
}) {
  const engines = useSelectedEngines();
  // 额度和快速模式属于被动展示。目录模式只复用本地快照，空缓存也不回退到握手。
  const cacheOnly = useContext(AcpStartupCacheContext) || !!client.getAcpSettingsSnapshot;
  const enabled = !!client.getAcpAgent && (engines?.includes(engine) ?? true);
  const snapshot = useQuery({
    queryKey: acpSettingsSnapshotKey(engine),
    enabled: enabled && cacheOnly && !!client.getAcpSettingsSnapshot,
    queryFn: ({ signal }) => client.getAcpSettingsSnapshot?.(engine, { signal }) ?? null,
    retry: false,
    staleTime: Infinity,
  });
  const profile = useQuery({
    queryKey: ["acp-agent-profile", engine],
    enabled: enabled && !cacheOnly,
    queryFn: ({ signal }) =>
      client.getAcpAgent?.(engine, { signal }) ?? Promise.reject(new Error("ACP 身份端口不可用")),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const data = profile.data ?? snapshot.data?.profile;
  if (
    enabled &&
    !profile.isFetching &&
    !profile.isError &&
    data?.engine === engine &&
    visible(data)
  ) {
    return typeof children === "function"
      ? children(data, profile.dataUpdatedAt || snapshot.dataUpdatedAt)
      : children;
  }
  return null;
}
