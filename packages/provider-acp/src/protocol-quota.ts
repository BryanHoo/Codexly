import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AgentQuotaView } from "@codexly/protocol";
import { quotaResetTime } from "./quota-reset-time.js";

function remaining(meter: acp.QuotaMeter) {
  let used = meter.usedPercent;
  if (used == null && meter.limit != null && meter.limit > 0) {
    if (meter.remaining != null) used = 100 - (meter.remaining / meter.limit) * 100;
    else if (meter.used != null) used = (meter.used / meter.limit) * 100;
  }
  return used != null && Number.isFinite(used) ? Math.max(0, Math.min(100, 100 - used)) : null;
}

export function projectProtocolQuota({ pools }: acp.QuotaStatusResponse): AgentQuotaView {
  const view: AgentQuotaView = { fiveHour: null, sevenDay: null, reason: null };
  // 标识符是 Agent 私有值，不猜测周期。只把首个池的确切周期放入两个主窗口。
  for (const pool of pools) {
    for (const meter of pool.meters) {
      const value = remaining(meter);
      const resetAt = quotaResetTime(meter.resetsAt);
      if (
        pool === pools[0] &&
        meter.window === "PT5H" &&
        view.fiveHour === null &&
        value !== null
      ) {
        view.fiveHour = value;
        if (resetAt) view.fiveHourResetAt = resetAt;
      } else if (
        pool === pools[0] &&
        meter.window === "P7D" &&
        view.sevenDay === null &&
        value !== null
      ) {
        view.sevenDay = value;
        if (resetAt) view.sevenDayResetAt = resetAt;
      } else if ((view.meters?.length ?? 0) < 64) {
        const label = [pool.label, meter.label ?? meter.window].filter(Boolean).join(" · ");
        (view.meters ??= []).push({
          label: (label || "额度").slice(0, 128),
          remaining: value,
          ...(resetAt && { resetAt }),
        });
      }
    }
  }
  if (view.fiveHour === null && view.sevenDay === null && !view.meters?.length)
    view.reason = "NO_ACCOUNT_LIMITS";
  return view;
}

export class AcpQuota {
  #latest?: AgentQuotaView;

  register(client: ReturnType<typeof acp.client>) {
    return client.onNotification(acp.methods.client.quota.statusUpdate, ({ params }) => {
      this.#latest = projectProtocolQuota(params);
    });
  }

  async read(transport: acp.ClientConnection, signal?: AbortSignal) {
    const previous = this.#latest;
    const stop = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    const response = await transport.agent.request(
      acp.methods.agent.quota.status,
      {},
      {
        cancellationSignal: stop,
        stopWaitingOnCancel: true,
      },
    );
    // 通知是连接级完整快照，查询发出后收到的推送不能被迟到的响应覆盖。
    return this.#latest && this.#latest !== previous
      ? this.#latest
      : projectProtocolQuota(response);
  }
}
