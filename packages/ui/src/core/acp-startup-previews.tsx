import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type AgentEngine,
  type AcpDefaults,
  type AcpConfigPreview,
} from "@codexly/protocol";
import type { AcpDraftClient } from "./use-acp-draft.js";
import type { AcpAuthClient } from "./acp-auth-settings.js";
import { warmAcpPreviews } from "./acp-preview-cache.js";

export interface AcpEngineSetupClient extends AcpAuthClient {
  importAcpHistory?: (engine: AgentEngine, options: { signal: AbortSignal }) => Promise<void>;
  getAcpDefaults: (engine: AgentEngine) => Promise<AcpDefaults>;
  previewAcpConfig?: AcpDraftClient["previewAcpConfig"];
  getAcpConfigCache?: (
    engine: AgentEngine,
    options: { signal: AbortSignal },
  ) => Promise<AcpConfigPreview | null>;
  refreshAcpConfigCache?: (
    engine: AgentEngine,
    options: { signal: AbortSignal },
  ) => Promise<AcpConfigPreview | null>;
}

// 只读取当前宿主的模型快照。远端工作区复用此逻辑，无需触发本机引导、历史导入或修改开关。
export function useAcpStartupPreviews(
  client: AcpEngineSetupClient,
  engines: readonly AgentEngine[] | undefined,
) {
  const cache = useQueryClient();
  useEffect(() => {
    if (!engines) return;
    if (client.getAcpConfigCache && client.refreshAcpConfigCache) {
      const read = client.getAcpConfigCache.bind(client);
      const refresh = client.refreshAcpConfigCache.bind(client);
      void warmAcpPreviews(
        cache,
        engines,
        (engine, signal) => refresh(engine, { signal }),
        undefined,
        (engine, signal) => read(engine, { signal }),
      );
      return;
    }
    const preview = client.previewAcpConfig;
    if (!preview) return;
    // 旧端口也延迟到用户请求模型时才预览。
    void warmAcpPreviews(
      cache,
      engines,
      (engine, signal) =>
        preview.call(
          client,
          TEMPORARY_TASK_SCOPE_ID,
          engine,
          { values: {}, includeCommands: true },
          { signal },
        ),
      undefined,
      () => Promise.resolve(null),
    );
  }, [cache, client, engines]);
}
