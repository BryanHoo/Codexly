import { expect, it } from "vitest";
import { projectQuota, readNativeQuota } from "./account-quota.js";

it("保留已知额度窗口和预算各自的刷新时间", () => {
  const resetAt = "2027-01-15T08:00:00.000Z";
  const resetMs = Date.parse(resetAt);
  expect(
    projectQuota("codex", {
      rateLimits: {
        primary: { windowDurationMins: 10080, usedPercent: 100, resetsAt: resetMs / 1000 },
        secondary: { windowDurationMins: 60, usedPercent: 50, resetsAt: resetMs / 1000 + 3600 },
      },
    }),
  ).toMatchObject({
    sevenDay: 0,
    sevenDayResetAt: resetAt,
    meters: [{ label: "60 min", remaining: 50, resetAt: "2027-01-15T09:00:00.000Z" }],
  });
  const claude = projectQuota("claude", {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 20, resets_at: "2027-01-15T16:00:00+08:00" },
      seven_day: { utilization: 30, resets_at: "invalid" },
      seven_day_sonnet: { utilization: 40, resets_at: resetAt },
      model_scoped: [{ display_name: "Fable", utilization: 50, resets_at: resetAt }],
    },
  });
  expect(claude).toMatchObject({
    fiveHour: 80,
    fiveHourResetAt: resetAt,
    sevenDay: 70,
    meters: [
      { label: "seven_day_sonnet", remaining: 60, resetAt },
      { label: "Fable", remaining: 50, resetAt },
    ],
  });
  expect(claude.sevenDayResetAt).toBeUndefined();
  expect(
    projectQuota("acp-opencode-v2", {
      data: {
        go: { monthly: { percent: 63, resetsAt: resetMs } },
        budgets: [{ id: "team", limit: 50, spent: 5, resetsAt: resetMs }],
      },
    }).meters,
  ).toEqual([
    { label: "monthly", remaining: 37, resetAt },
    { label: "team", remaining: 90, resetAt },
  ]);
  expect(
    projectQuota("acp-github-copilot-cli", {
      quotaSnapshots: { chat: { remainingPercentage: 0, resetDate: "2027-01-15" } },
    }).meters,
  ).toEqual([{ label: "chat", remaining: 0, unlimited: false, resetAt: "2027-01-15" }]);
});

it("Codex 的独立额度桶保留各自的窗口，不重复主额度", () => {
  const main = {
    limitId: "codex",
    primary: { windowDurationMins: 10080, usedPercent: 20, resetsAt: 1800000000 },
  };
  expect(
    projectQuota("codex", {
      rateLimits: main,
      rateLimitsByLimitId: {
        codex: main,
        spark: {
          limitName: "Spark",
          primary: { windowDurationMins: 10080, usedPercent: 70, resetsAt: 1800000060 },
        },
      },
    }),
  ).toMatchObject({
    sevenDay: 80,
    meters: [{ label: "Spark · 7d", remaining: 30, resetAt: "2027-01-15T08:01:00.000Z" }],
  });
});

it("按真实周期解释账号额度，保留耗尽、无限额及缺失值", () => {
  expect(
    projectQuota("codex", {
      rateLimits: {
        primary: { windowDurationMins: 10080, usedPercent: 100 },
        secondary: { windowDurationMins: 300, usedPercent: 1 },
      },
    }),
  ).toMatchObject({ fiveHour: 99, sevenDay: 0 });
  expect(
    projectQuota("claude", {
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 12.5 } },
    }),
  ).toMatchObject({ fiveHour: 87.5, sevenDay: null });
  expect(
    projectQuota("acp-github-copilot-cli", {
      quotaSnapshots: {
        chat: { remainingPercentage: 0 },
        completions: { entitlementRequests: -1 },
      },
    }).meters,
  ).toEqual([
    { label: "chat", remaining: 0, unlimited: false },
    { label: "completions", remaining: null, unlimited: true },
  ]);
  expect(
    projectQuota("acp-opencode", {
      data: { go: { monthly: { percent: 63 } }, budgets: [{ id: "team", limit: 50, spent: 5 }] },
    }).meters,
  ).toEqual([
    { label: "monthly", remaining: 37 },
    { label: "team", remaining: 90 },
  ]);
});
it.skipIf(process.env["CODEXLY_QUOTA_LIVE"] !== "1").each(["codex", "claude"] as const)(
  "本机 %s 只读额度控制请求",
  async (engine) => {
    const quota = await readNativeQuota(
      engine,
      { command: engine, args: [] },
      process.env,
      process.cwd(),
    );
    expect(quota).toHaveProperty("sevenDay");
  },
  25000,
);

it("Copilot 使用带 Content-Length 的只读 RPC 接收分块回包", async () => {
  const peer = `process.stdin.once("data",data=>{
    const q=JSON.parse(data.toString().split("\\r\\n\\r\\n")[1]);
    if(q.method!=="account.getQuota")process.exit(2);
    const body=JSON.stringify({jsonrpc:"2.0",id:q.id,result:{quotaSnapshots:{chat:{remainingPercentage:61}}}});
    process.stdout.write("Content-Length: "+Buffer.byteLength(body)+"\\r\\n");
    setTimeout(()=>process.stdout.write("\\r\\n"+body),5);
  })`;
  const quota = await readNativeQuota(
    "acp-github-copilot-cli",
    { command: process.execPath, args: ["-e", peer, "--", "--acp"] },
    process.env,
    process.cwd(),
  );
  expect(quota.meters?.[0]?.remaining).toBe(61);
});
