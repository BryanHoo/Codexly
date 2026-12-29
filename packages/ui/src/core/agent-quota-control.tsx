import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Clock, Gauge, RefreshCw } from "lucide-react";
import { canShowAcpQuota } from "@codexly/frontend-core/acp-config-visibility";
import { agentEngineName, type AgentEngine, type AgentQuotaView } from "@codexly/protocol";
import { Popover } from "radix-ui";
import { AcpProfileGate, type AcpProfileClient } from "./acp-fast-mode-gate.js";
import { Button } from "./button.js";
import { Progress } from "./progress.js";
import { TooltipLabel } from "./tooltip.js";

export interface QuotaClient extends AcpProfileClient {
  getAgentQuota?(engine: AgentEngine, options: { signal: AbortSignal }): Promise<AgentQuotaView>;
}

const engineNames: Record<string, string> = {
  "acp-codefree-o": "CodeFree O",
  "acp-github-copilot-cli": "GitHub Copilot",
};

const meterLabels: Record<string, [string, string]> = {
  rolling: ["5 小时", "5 hours"],
  weekly: ["周额度", "Weekly quota"],
  monthly: ["月额度", "Monthly quota"],
  premium_interactions: ["月度高级请求", "Monthly premium interactions"],
  chat: ["月度聊天", "Monthly chat"],
  completions: ["月度补全", "Monthly completions"],
};

type QuotaRow = NonNullable<AgentQuotaView["meters"]>[number];

function quotaRows(quota: AgentQuotaView): QuotaRow[] {
  const rows: QuotaRow[] = [
    {
      label: "weekly",
      remaining: quota.sevenDay,
      ...(quota.sevenDayResetAt && { resetAt: quota.sevenDayResetAt }),
    },
    {
      label: "rolling",
      remaining: quota.fiveHour,
      ...(quota.fiveHourResetAt && { resetAt: quota.fiveHourResetAt }),
    },
    ...(quota.meters ?? []),
  ];
  // 额度用完时的 0% 与供应商明确标出的不限额都是真实额度。
  return rows.filter(
    (row) => row.remaining !== null || row.unlimited === true || row.resetAt !== undefined,
  );
}

function QuotaDetails({
  schedule,
  rows,
  zh,
}: {
  schedule: AgentQuotaView["workdaySchedule"];
  rows: QuotaRow[];
  zh: boolean;
}) {
  const locale = zh ? "zh-CN" : "en-US";
  let resetFormatter: Intl.DateTimeFormat | undefined;
  return (
    <>
      <ul className="space-y-4 px-4 py-3.5">
        {rows.map(({ label, remaining, resetAt, unlimited }, index) => {
          const localized = Object.hasOwn(meterLabels, label) ? meterLabels[label] : undefined;
          const displayLabel = localized?.[zh ? 0 : 1] ?? label;
          // 仅公布日期时保留日历日，精确时间按查看设备的时区显示。
          const timestamp = resetAt ? Date.parse(resetAt) : NaN;
          const resetLabel =
            resetAt && Number.isFinite(timestamp)
              ? resetAt.length === 10
                ? resetAt
                : (resetFormatter ??= new Intl.DateTimeFormat(locale, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })).format(timestamp)
              : undefined;
          const percentLabel =
            remaining === null
              ? null
              : remaining.toLocaleString(locale, { maximumFractionDigits: 1 }) + "%";
          return (
            <li key={label + String(index)} className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-3 text-body-small">
                <span className="min-w-0 font-medium wrap-anywhere">{displayLabel}</span>
                {unlimited ? (
                  <span className="shrink-0 font-semibold">
                    <span aria-hidden="true">∞</span>
                    <span className="sr-only">{zh ? "不限额" : "Unlimited"}</span>
                  </span>
                ) : percentLabel !== null ? (
                  <span className="flex shrink-0 items-baseline gap-1 tabular-nums">
                    <span className="text-caption text-muted-foreground">
                      {zh ? "剩余" : "Left"}
                    </span>
                    <span className="font-semibold">{percentLabel}</span>
                  </span>
                ) : null}
              </div>
              {percentLabel !== null && !unlimited ? (
                <Progress
                  className="bg-control-hover"
                  value={remaining}
                  aria-label={displayLabel}
                  aria-valuetext={zh ? "剩余 " + percentLabel : percentLabel + " remaining"}
                />
              ) : null}
              {resetLabel ? (
                <time
                  dateTime={resetAt}
                  className="block text-caption tabular-nums text-muted-foreground"
                >
                  {zh ? "重置时间 " : "Resets "}
                  {resetLabel}
                </time>
              ) : null}
            </li>
          );
        })}
      </ul>
      {schedule ? (
        <div className="flex items-start gap-2 border-t border-separator bg-control px-4 py-2.5 text-caption text-muted-foreground">
          <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p>
            {zh ? "限额生效于工作日 " : "Limits apply on weekdays "}
            <span className="whitespace-nowrap tabular-nums">
              {schedule.startTime}–{schedule.endTime}
            </span>{" "}
            <span className="wrap-anywhere">({schedule.timeZone})</span>
          </p>
        </div>
      ) : null}
    </>
  );
}

function AccountQuota({
  engine,
  profileUpdatedAt,
  name,
  zh,
  client,
}: {
  engine: AgentEngine;
  profileUpdatedAt: number;
  name: string;
  zh: boolean;
  client: QuotaClient;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  // 查询额度也会启动 Agent。支持快照的客户端只在用户展开额度时读取。
  const [open, setOpen] = useState(false);
  const lazy = !!client.getAcpSettingsSnapshot;
  const { data, isError, isFetching, isStale, refetch } = useQuery({
    // 同一份身份快照共享请求。登出或更换凭据时取消旧查询，避免复用上一个账号的额度。
    queryKey: ["acp-agent-quota", engine, profileUpdatedAt],
    enabled: !lazy || open,
    queryFn: ({ signal }) =>
      client.getAgentQuota?.(engine, { signal }) ??
      Promise.reject(new Error("Agent 额度端口不可用")),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const rows = data ? quotaRows(data) : [];
  if (!lazy && rows.length === 0) return null;

  const title = name + (zh ? " 剩余额度" : " remaining quota");
  const refreshLabel = zh ? "刷新额度" : "Refresh quota";
  const refresh = () => {
    void refetch({ cancelRefetch: false });
  };
  return (
    <Popover.Root
      onOpenChange={(next) => {
        setOpen(next);
        if (!lazy && next && isStale) refresh();
      }}
    >
      <Popover.Trigger asChild>
        <TooltipLabel tip={title}>
          <Button type="button" size="icon-toolbar" variant="ghost" aria-label={title}>
            <Gauge className="size-4.5" aria-hidden="true" />
          </Button>
        </TooltipLabel>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={cardRef}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          aria-label={title}
          data-floating-surface=""
          className="z-50 max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-surface border border-separator-strong bg-panel text-foreground shadow-floating outline-none"
          onOpenAutoFocus={(event) => {
            // 先聚焦卡片以宣读标题，按 Tab 再进入刷新按钮。
            event.preventDefault();
            cardRef.current?.focus();
          }}
        >
          <div className="flex items-center gap-2.5 border-b border-separator px-4 py-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-control bg-brand-soft text-brand">
              <Gauge className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 text-body-small font-semibold">
                {zh ? "账号额度" : "Account quota"}
                {data?.tier ? (
                  <span className="max-w-full rounded-pill bg-control px-1.5 text-caption font-medium text-muted-foreground wrap-anywhere">
                    {data.tier}
                  </span>
                ) : null}
              </div>
              <p className="truncate text-caption text-muted-foreground">{name}</p>
            </div>
            <TooltipLabel tip={refreshLabel}>
              <Button
                type="button"
                variant="ghost"
                size="icon-compact"
                aria-label={refreshLabel}
                disabled={isFetching}
                onClick={refresh}
              >
                <RefreshCw
                  className={isFetching ? "size-3.5 motion-safe:animate-spin" : "size-3.5"}
                  aria-hidden="true"
                />
              </Button>
            </TooltipLabel>
          </div>
          {rows.length ? (
            <QuotaDetails schedule={data?.workdaySchedule} rows={rows} zh={zh} />
          ) : !isError && !isFetching ? (
            <p role="status" className="px-4 py-3 text-label text-muted-foreground">
              {zh ? "暂无额度信息" : "Quota unavailable"}
            </p>
          ) : null}
          {isError || isFetching ? (
            <p role="status" className="px-4 py-2.5 text-caption text-muted-foreground">
              {isFetching
                ? zh
                  ? "正在刷新额度…"
                  : "Refreshing quota…"
                : zh
                  ? "读取额度失败，请重试"
                  : "Could not read quota. Try again."}
            </p>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function AgentQuotaControl({
  client,
  language,
  engine,
}: {
  client: QuotaClient;
  language: string;
  engine: AgentEngine;
}) {
  if (engine === "acp-antigravity-acp" || !client.getAcpAgent || !client.getAgentQuota) return null;
  return (
    <AcpProfileGate engine={engine} client={client} visible={canShowAcpQuota}>
      {(profile, updatedAt) => (
        <AccountQuota
          key={engine + ":" + String(updatedAt)}
          engine={engine}
          profileUpdatedAt={updatedAt}
          name={engineNames[engine] ?? profile.agentInfo?.title ?? agentEngineName(engine)}
          client={client}
          zh={language.startsWith("zh")}
        />
      )}
    </AcpProfileGate>
  );
}
