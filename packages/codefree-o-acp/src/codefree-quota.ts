import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { AgentQuotaViewSchema, type CodefreeQuotaView } from "@codexly/protocol";
import { Value } from "@sinclair/typebox/value";
import { quotaResetTime } from "../../provider-acp/src/quota-reset-time.js";

interface WindowUsage {
  period: "5H" | "7D";
  used?: number;
  limit?: number;
  usagePercent?: number;
  resetAt?: number | string;
}
export interface CodefreeQuotaFields {
  notification?: WindowUsage & { eventId: string };
  exhausted?: boolean;
  period?: WindowUsage["period"];
  periods?: WindowUsage["period"][];
  periodDetails?: WindowUsage[];
  used?: number;
  limit?: number;
  resetAt?: NonNullable<WindowUsage["resetAt"]>;
}

const labels = { "5H": "5 小时", "7D": "周" };
const valid = (value?: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

// 原生通知可能使用 Unix 秒或毫秒，额度快照则使用带时区的 ISO 时间。
function codefreeResetTime(value: unknown) {
  return quotaResetTime(
    value,
    typeof value === "number" && value < 1e11 ? "seconds" : "milliseconds",
  );
}

function formatResetTime(iso: string) {
  return iso.length === 10 ? iso : iso.replace("T", " ").slice(0, 19) + " UTC";
}

function describe(window: WindowUsage) {
  const fields = [];
  if (valid(window.usagePercent)) fields.push(`已用 ${String(window.usagePercent)}%`);
  if (valid(window.used)) fields.push(`已用 ${window.used.toLocaleString("zh-CN")} token`);
  if (valid(window.limit)) fields.push(`上限 ${window.limit.toLocaleString("zh-CN")} token`);
  const resetAt = codefreeResetTime(window.resetAt);
  if (resetAt) fields.push(`重置时间 ${formatResetTime(resetAt)}`);
  return [labels[window.period] + "额度", ...fields].join(" · ");
}

/** 从供应商原生事件读取账号额度；可选的计数和重置时间仅在服务端实际提供时展示。 */
export function codefreeQuotaNotice(
  type: string,
  data: CodefreeQuotaFields,
): SessionUpdate | undefined {
  const warning = data.notification;
  if (type === "codefree.quota.warning" && warning && labels[warning.period]) {
    return {
      sessionUpdate: "notice",
      severity: data.exhausted ? "error" : "warning",
      title: "CodeFree O " + labels[warning.period] + (data.exhausted ? "额度已耗尽" : "额度预警"),
      description: describe(warning),
    };
  }
  if (type !== "codefree.quota.exhausted" || !data.period) return;
  // 双窗口可同时耗尽。顶层计数属于主窗口，避免误用到另一个周期。
  const periods = new Set([data.period, ...(data.periods ?? [])]);
  const lines = Array.from(periods)
    .filter((period) => labels[period])
    .map((period) =>
      describe({
        ...(period === data.period
          ? { used: data.used, limit: data.limit, resetAt: data.resetAt }
          : {}),
        ...data.periodDetails?.find((detail) => detail.period === period),
        period,
      }),
    );
  return {
    sessionUpdate: "notice",
    severity: "error",
    title: "CodeFree O 额度已耗尽",
    description: lines.join("\n"),
  };
}

interface QuotaMeter {
  usagePercent?: number;
  resetAt?: WindowUsage["resetAt"] | null;
}
export interface CodefreeQuotaSnapshot {
  quotaStatus?: string;
  statusReason?: string | null;
  sevenDay?: QuotaMeter | null;
  fiveHour?: QuotaMeter | null;
  level?: { level?: unknown; displayName?: unknown } | null;
  quotaWorkTime?: { startTime?: unknown; endTime?: unknown; timeZone?: unknown } | null;
}

/** 原生 /usage 的进度条表示剩余量，服务端 usagePercent 表示已用量。空窗口保留为未知。 */
export function quotaView(snapshot: CodefreeQuotaSnapshot): CodefreeQuotaView {
  const remaining = (meter?: QuotaMeter | null) => {
    const used = meter?.usagePercent;
    return typeof used === "number" && Number.isFinite(used)
      ? Math.min(100, Math.max(0, 100 - used))
      : null;
  };
  const fiveHourResetAt = codefreeResetTime(snapshot.fiveHour?.resetAt);
  const sevenDayResetAt = codefreeResetTime(snapshot.sevenDay?.resetAt);
  const tier = [snapshot.level?.displayName, snapshot.level?.level].find(
    (value): value is string => typeof value === "string" && !!value.trim() && value.length <= 64,
  );
  // 仅透传原生时段需要的三个字段，兼容旧版缺失的字段和供应商新增字段。
  const { startTime, endTime, timeZone } = snapshot.quotaWorkTime ?? {};
  const schedule = { startTime, endTime, timeZone };
  return {
    fiveHour: remaining(snapshot.fiveHour),
    sevenDay: remaining(snapshot.sevenDay),
    ...(fiveHourResetAt && { fiveHourResetAt }),
    ...(sevenDayResetAt && { sevenDayResetAt }),
    ...(tier && { tier: tier.trim() }),
    ...(Value.Check(AgentQuotaViewSchema.properties.workdaySchedule, schedule) && {
      workdaySchedule: schedule,
    }),
    reason: typeof snapshot.statusReason === "string" ? snapshot.statusReason : null,
  };
}
export function quotaSummary(snapshot: CodefreeQuotaSnapshot) {
  const reasons: Record<string, string> = {
    OUTSIDE_GRAY_SCOPE: "当前账号未纳入额度灰度范围",
    OUTSIDE_WORK_TIME: "当前不在额度限制时段",
    VIP: "当前账号享有额度豁免",
    CONFIG_UNAVAILABLE: "额度配置暂不可用",
  };
  const reason = snapshot.statusReason;
  const lines: string[] = reason ? [reasons[reason] ?? reason] : [];
  const view = quotaView(snapshot);
  for (const [label, remaining, resetAt] of [
    ["周", view.sevenDay, view.sevenDayResetAt],
    ["5 小时", view.fiveHour, view.fiveHourResetAt],
  ] as const) {
    if (remaining === null && reason && !resetAt) continue;
    const summary = remaining === null ? "暂无数据" : `剩余 ${remaining.toLocaleString("zh-CN")}%`;
    const reset = resetAt ? ` · 刷新时间 ${formatResetTime(resetAt)}` : "";
    lines.push(`${label}额度${summary}${reset}`);
  }
  return lines.join("\n");
}
