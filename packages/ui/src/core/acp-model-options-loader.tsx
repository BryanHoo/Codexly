import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect } from "react";
import type { AgentEngine } from "@codexly/protocol";
import {
  isAcpModelOption,
  readCachedAcpPreview,
  rememberAcpModelOptions,
  type AcpModelChange,
} from "./acp-preview-cache.js";
import { Button } from "./button.js";
import type { AcpDraftClient } from "./use-acp-draft.js";

/** 仅在缺少目标模型快照时挂载。预览不占用草稿的发送锁，也不写入会话。 */
export function AcpModelOptionsLoader({
  engine,
  projectId,
  change,
  preview,
  english,
}: {
  engine: AgentEngine;
  projectId: string;
  change: AcpModelChange;
  preview: AcpDraftClient["previewAcpConfig"];
  english: boolean;
}) {
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ["acp-model-options", projectId, engine, change.configId, change.value],
    queryFn: async ({ signal }) => {
      const { configOptions } = await preview(
        projectId,
        engine,
        { values: {}, change },
        { signal },
      );
      const model = configOptions.find(isAcpModelOption);
      if (model?.id !== change.configId || model.currentValue !== change.value)
        throw new Error("ACP_MODEL_PREVIEW_MISMATCH");
      return configOptions;
    },
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  });
  useEffect(() => {
    if (!query.data) return;
    // 预览期间真实会话可能已经更新，不能用迟到的结果覆盖它。
    const known = readCachedAcpPreview(cache, engine)?.modelOptions;
    if (!known?.some((entry) => entry.modelId === change.value))
      rememberAcpModelOptions(cache, engine, query.data);
  }, [cache, engine, change.value, query.data]);
  if (query.isError)
    return (
      <Button type="button" variant="ghost" size="toolbar" onClick={() => void query.refetch()}>
        <RefreshCw aria-hidden="true" />
        {english ? "Retry options" : "重试加载选项"}
      </Button>
    );
  return (
    <Button
      type="button"
      variant="ghost"
      size="toolbar"
      disabled
      aria-busy="true"
      aria-label={english ? "Loading model options" : "正在加载模型选项"}
    >
      <LoaderCircle className="animate-spin" aria-hidden="true" />
    </Button>
  );
}
