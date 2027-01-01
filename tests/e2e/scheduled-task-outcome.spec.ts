import { expect, test } from "./fixtures/app-shell.js";
import { mockScheduledPlans, savedPlan } from "./fixtures/scheduled-plans.js";

for (const status of ["unknown", "claimed"] as const) {
  test(`计划处于 ${status} 时只允许查看历史，不允许重复启动或覆盖 @cross-browser`, async ({
    page,
  }) => {
    const plan = savedPlan("巡检恢复");
    plan.canEdit = false;
    const state = await mockScheduledPlans(page, plan);
    state.history.push({
      runId: "run-outcome",
      status,
      taskId: "task-a",
      error: null,
      claimedAt: Date.now(),
      definitionRevision: 3,
    });
    await page.goto("/p/codexly/scheduled");
    await page.getByRole("button", { name: plan.definition.name, exact: true }).click();
    await expect(page.getByRole("button", { name: "立即运行", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "保存计划", exact: true })).toBeDisabled();
    await expect(page.getByText("计划有运行中或待确认的记录，暂时无法编辑。")).toBeVisible();
    await expect(
      page.getByText(status === "unknown" ? "待确认" : "准备启动", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "打开任务", exact: true })).toBeVisible();
  });
}
