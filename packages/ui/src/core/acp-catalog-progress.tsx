import { useQuery } from "@tanstack/react-query";
import type { AcpAgentCatalogProgress, AcpAgentInstallationStage } from "@codexly/protocol";
import { useEffect, useState } from "react";
import { Progress } from "./progress.js";

export interface AcpCatalogProgressReader {
  getAcpAgentCatalogProgress(options?: { signal?: AbortSignal }): Promise<AcpAgentCatalogProgress>;
}

// 两端使用同一个轻量快照查询，只在发现或用户操作进行期间读取。
export function useAcpCatalogProgress(client: Partial<AcpCatalogProgressReader>, active: boolean) {
  const enabled = active && !!client.getAcpAgentCatalogProgress;
  const query = useQuery({
    queryKey: ["acp-agent-catalog-progress"],
    queryFn: ({ signal }) =>
      client.getAcpAgentCatalogProgress?.({ signal }) ?? Promise.resolve({ operations: [] }),
    enabled,
    refetchInterval: enabled ? 750 : false,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  return enabled && !query.isError ? query.data : undefined;
}

const stages = {
  preparing: ["正在准备", "Preparing"],
  checking: ["正在检查更新", "Checking for updates"],
  installing: ["正在下载并安装依赖", "Downloading and installing dependencies"],
  downloading: ["正在下载安装包", "Downloading package"],
  verifying: ["正在校验安装包", "Verifying package"],
  extracting: ["正在解压安装包", "Extracting package"],
  publishing: ["正在保存安装结果", "Saving installation"],
  removing: ["正在移除", "Removing"],
} as const;

export function acpStage(progress: AcpAgentInstallationStage | undefined, zh: boolean) {
  const label = stages[progress?.stage ?? "preparing"][zh ? 0 : 1];
  if (progress?.stage !== "downloading") return { label };
  if (progress.total && progress.received <= progress.total) {
    const percent = Math.floor((progress.received / progress.total) * 100);
    return { label, percent, detail: `${String(percent)}%` };
  }
  if (!progress.received) return { label };
  if (progress.received < 1024) return { label, detail: `${String(progress.received)} B` };
  const detail =
    progress.received < 1024 * 1024
      ? `${String(Math.floor(progress.received / 1024))} KiB`
      : `${(progress.received / (1024 * 1024)).toFixed(1)} MiB`;
  return { label, detail };
}

export function AcpStage({
  progress,
  zh,
}: Readonly<{ progress?: AcpAgentInstallationStage | undefined; zh: boolean }>) {
  const { label, percent, detail } = acpStage(progress, zh);
  const transferring = progress?.stage === "installing" || progress?.stage === "downloading";
  const estimating = transferring && percent === undefined && detail === undefined;
  const [estimate, setEstimate] = useState(1);
  const estimatedDetail = estimating ? `${zh ? "约" : "Est."} ${String(estimate)}%` : undefined;
  const displayedDetail = detail ?? estimatedDetail;

  useEffect(() => {
    // 原生 CLI 可能只报告安装阶段。估算在 90% 停止，收到实际数据或离开当前阶段时取消计时。
    if (!estimating || estimate >= 90) return;
    const timer = window.setTimeout(() => {
      setEstimate(Math.min(90, estimate + (estimate < 60 ? 3 : 1)));
    }, 1_000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [estimating, estimate]);

  return (
    <div className="w-full min-w-0 space-y-1.5 text-label text-muted-foreground">
      <p className="flex flex-wrap justify-between gap-x-2">
        <span role="status">{label}</span>
        {displayedDetail ? <span className="tabular-nums">{displayedDetail}</span> : null}
      </p>
      {transferring ? (
        <Progress
          value={estimating ? estimate : (percent ?? null)}
          aria-label={label}
          aria-valuetext={estimatedDetail}
        />
      ) : null}
    </div>
  );
}
