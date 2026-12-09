import { canShowAcpFastMode } from "@codexly/frontend-core/acp-config-visibility";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AcpAgentProfile, AgentEngine } from "@codexly/protocol";
import { useSelectedEngines } from "./engine-selection.js";

export interface AcpProfileClient {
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
  // 空目录中的默认占位引擎不能发起身份请求。宿主确认启用后才开始查询。
  const enabled = !!client.getAcpAgent && (engines?.includes(engine) ?? true);
  const profile = useQuery({
    queryKey: ["acp-agent-profile", engine],
    enabled,
    queryFn: ({ signal }) =>
      client.getAcpAgent?.(engine, { signal }) ?? Promise.reject(new Error("ACP 身份端口不可用")),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  if (
    enabled &&
    !profile.isFetching &&
    !profile.isError &&
    profile.data?.engine === engine &&
    visible(profile.data)
  ) {
    return typeof children === "function"
      ? children(profile.data, profile.dataUpdatedAt)
      : children;
  }
  return null;
}
