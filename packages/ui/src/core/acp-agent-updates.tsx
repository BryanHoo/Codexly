import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import type { AcpCatalogClient } from "./acp-catalog-settings.js";
import { toast } from "./notifications.js";
import { useSettingsNavigation } from "./settings-save-status.js";

import {
  AcpAgentUpdateContext,
  useAcpAgentUpdateRequest,
  type AcpAgentUpdateRequest,
} from "./acp-composer-settings.js";

export function useAcpAgentUpdates(
  client: Partial<AcpCatalogClient>,
  catalog: AcpAgentCatalogPage | undefined,
) {
  const versions = catalog?.agents.flatMap((agent) =>
    agent.enabled && agent.installed && agent.canUpdate && agent.installedVersion
      ? [[agent.engine, agent.installedVersion]]
      : [],
  );
  return useQuery({
    queryKey: ["acp-agent-updates", versions],
    enabled: !!client.updateAcpAgent && !!versions?.length,
    // 元数据检查由客户端超时约束，设置开关或启动组件重挂载时仍可复用同一请求。
    queryFn: () =>
      client.getAcpAgentCatalog?.({ checkUpdates: true }) ??
      Promise.reject(new Error("ACP unavailable")),
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}

export function AcpStartupUpdates({
  client,
  catalog,
  zh,
  children,
}: Readonly<{
  client: Partial<AcpCatalogClient>;
  catalog: AcpAgentCatalogPage | undefined;
  zh: boolean;
  children: ReactNode;
}>) {
  const cache = useQueryClient();
  const [offers, setOffers] = useState<AcpAgentCatalogPage["agents"]>();
  const notices = useRef(new Map<string, AcpAgentUpdateRequest>());
  const [request, setRequest] = useState<AcpAgentUpdateRequest>();
  const updates = useAcpAgentUpdates(client, offers === undefined ? catalog : undefined);
  useEffect(() => {
    if (offers !== undefined || !catalog || !client.updateAcpAgent) return;
    const hasCandidates = catalog.agents.some(
      (agent) => agent.enabled && agent.installed && agent.canUpdate && agent.installedVersion,
    );
    if (hasCandidates && updates.isPending) return;
    // 固定首次检查结果，导航、刷新目录和安装操作均不会在本次启动再次发提醒。
    setOffers(updates.data?.agents ?? []);
  }, [offers, catalog, client, updates.data, updates.isPending]);
  const publish = useEffectEvent((agents: AcpAgentCatalogPage["agents"]) => {
    const active = notices.current;
    for (const agent of agents) {
      if (!agent.installedVersion || !agent.updateVersion) continue;
      const offer = { engine: agent.engine, installedVersion: agent.installedVersion };
      if (!canApply(catalog, offer)) continue;
      const id = toast.info(
        zh ? `${agent.name} 有可用更新` : `Update available for ${agent.name}`,
        {
          description: `${agent.installedVersion} → ${agent.updateVersion}`,
          duration: 0,
          action: {
            label: zh ? "更新" : "Update",
            onClick: () => {
              if (canApply(cache.getQueryData(["acp-agent-catalog"]), offer)) setRequest(offer);
            },
          },
        },
      );
      active.set(id, offer);
    }
    return () => {
      for (const id of active.keys()) toast.dismiss(id);
      active.clear();
    };
  });
  useEffect(() => {
    if (offers?.length) return publish(offers);
  }, [offers]);
  useEffect(() => {
    if (!catalog) return;
    for (const [id, offer] of notices.current) {
      if (canApply(catalog, offer)) continue;
      toast.dismiss(id);
      notices.current.delete(id);
    }
  }, [catalog]);
  return (
    <AcpAgentUpdateContext
      value={{
        request,
        consume: (offer) => {
          setRequest((current) => (current === offer ? undefined : current));
        },
      }}
    >
      {children}
    </AcpAgentUpdateContext>
  );
}

export function canApply(catalog: AcpAgentCatalogPage | undefined, request: AcpAgentUpdateRequest) {
  return !!catalog?.agents.some(
    (agent) =>
      agent.engine === request.engine &&
      agent.enabled &&
      agent.installed &&
      agent.canUpdate &&
      agent.installedVersion === request.installedVersion,
  );
}

/** 已打开其他设置页时，先走现有保存屏障，再切入 ACP。 */
export function AcpAgentUpdateNavigation({
  active,
  open,
}: Readonly<{ active: boolean; open: () => void }>) {
  const request = useAcpAgentUpdateRequest()?.request;
  const navigate = useSettingsNavigation();
  const openSettings = useEffectEvent(() => {
    navigate(open);
  });
  useEffect(() => {
    if (request && !active) openSettings();
  }, [request, active]);
  return null;
}
