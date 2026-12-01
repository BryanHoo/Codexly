import { useQueries } from "@tanstack/react-query";
import { hasAcpAgentConnection, type AgentEngine } from "@codexly/protocol";
import { useMemo } from "react";
import type { AcpProfileClient } from "./acp-fast-mode-gate.js";
import { useSelectedEngines } from "./engine-selection.js";

export function useSidebarTaskEngines(client: AcpProfileClient): ReadonlySet<AgentEngine> {
  const engines = useSelectedEngines() ?? [];
  const connected = useQueries({
    // 仅检查当前启用的 Agent，复用设置页的身份查询。登录失效或握手失败时隐藏对应历史。
    queries: engines.map((engine) => ({
      queryKey: ["acp-agent-profile", engine],
      enabled: !!client.getAcpAgent,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const profile = await client.getAcpAgent?.(engine, { signal });
        if (profile?.engine !== engine) throw new Error("ACP engine mismatch");
        return profile;
      },
      retry: false,
      staleTime: 30_000,
      refetchOnMount: "always" as const,
      // 用户可能在应用外登录或退出，回到窗口时更新已过期的连接状态。
      refetchOnWindowFocus: true,
    })),
    combine: (results) =>
      results.flatMap(({ isSuccess, data }) =>
        isSuccess && hasAcpAgentConnection(data) ? [data.engine] : [],
      ),
  });
  return useMemo(() => new Set(connected), [connected]);
}
