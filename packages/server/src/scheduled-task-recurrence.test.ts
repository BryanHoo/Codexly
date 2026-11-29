import { describe, expect, it } from "vitest";
import type { ScheduledTaskSchedule } from "@codexly/protocol";
import { previewScheduledTask } from "./scheduled-task-recurrence.js";
import { resolveNextScheduledRun } from "./scheduled-task-runtime.js";

function recurring(
  rrule: string,
  startAtUnixMs = Date.UTC(2030, 2, 8, 1, 15),
): Extract<ScheduledTaskSchedule, { type: "rrule" }> {
  return { type: "rrule", rrule, startAtUnixMs };
}

describe("scheduled task recurrence execution", () => {
  it("seeks old hourly anchors while preserving the interval phase", async () => {
    const start = Date.UTC(1990, 0, 1, 9, 15);
    const after = Date.UTC(2030, 0, 1);
    const interval = 7 * 3_600_000;
    const next = start + Math.ceil((after + 1 - start) / interval) * interval;
    expect(
      await previewScheduledTask(
        recurring("FREQ=HOURLY;INTERVAL=7;BYMINUTE=15;BYSECOND=0", start),
        after,
      ),
    ).toEqual(Array.from({ length: 5 }, (_, index) => next + index * interval));
  });
  it("keeps east-eight wall time and shares the preview with execution", async () => {
    const schedule = {
      ...recurring("FREQ=DAILY;BYHOUR=9;BYMINUTE=15;BYSECOND=0;COUNT=4"),
      timezone: "Asia/Shanghai",
    } satisfies ScheduledTaskSchedule;
    // 东八区的 09:15 对应 UTC 的 01:15，预览和实际调度使用同一组时间。
    const scheduledAt = (day: number) => Date.UTC(2030, 2, day, 1, 15);
    expect(await previewScheduledTask(schedule, Date.UTC(2030, 2, 8))).toEqual(
      [8, 9, 10, 11].map(scheduledAt),
    );
    expect(await resolveNextScheduledRun(schedule, scheduledAt(9))).toBe(scheduledAt(10));
    expect(await previewScheduledTask(schedule, scheduledAt(11))).toEqual([]);
  });

  it("includes the entire end date in the task timezone", async () => {
    const schedule = recurring(
      "FREQ=DAILY;BYHOUR=23;BYMINUTE=0;BYSECOND=0;UNTIL=20300102T155959Z",
      Date.UTC(2030, 0, 1, 15),
    );
    expect(await previewScheduledTask(schedule, Date.UTC(2030, 0, 1))).toEqual([
      Date.UTC(2030, 0, 1, 15),
      Date.UTC(2030, 0, 2, 15),
    ]);
  });

  it.each([
    ["FREQ=WEEKLY;WKST=MO;BYDAY=SA,SU;BYHOUR=9;BYMINUTE=15;BYSECOND=0", [5, 6, 12, 13, 19]],
    ["FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=15;BYSECOND=0", [31]],
  ] as const)("evaluates calendar selections: %s", async (rrule, days) => {
    const dates = await previewScheduledTask(
      recurring(rrule, Date.UTC(2030, 0, 1)),
      Date.UTC(2030, 0, 1),
    );
    expect(dates.slice(0, days.length)).toEqual(days.map((day) => Date.UTC(2030, 0, day, 1, 15)));
    expect(dates).toHaveLength(5);
  });
});
