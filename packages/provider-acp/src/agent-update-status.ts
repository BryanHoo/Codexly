import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { findAgentUpdate, registry } from "./agent-registry.js";
import { readAcpUpdateRegistry } from "./agent-registry-update.js";

export async function withAgentUpdateStatus(
  page: AcpAgentCatalogPage,
  signal: AbortSignal,
): Promise<AcpAgentCatalogPage> {
  let index: Promise<unknown[]> | undefined;
  // 同批检查只下载一次 ACP 目录，厂商自有发布源并行读取。单个源失败不影响其他提醒。
  const readRegistry = () => (index ??= readAcpUpdateRegistry(signal));
  const agents = await Promise.all(
    page.agents.map(async (agent) => {
      const entry = registry.get(agent.engine);
      if (!agent.enabled || !agent.canUpdate || !agent.installedVersion || !entry) return agent;
      const update = await findAgentUpdate(
        entry,
        agent.installedVersion,
        signal,
        readRegistry,
      ).catch(() => undefined);
      return update ? { ...agent, updateVersion: update.version } : agent;
    }),
  );
  return { agents };
}
