import { expect, test } from "./fixtures/app-shell.js";

test("活动摘要让同一张任务卡从待审批转为待回答，再恢复运行 @cross-browser", async ({ page }) => {
  const task = {
    projectId: "codexly",
    taskId: "task-1",
    taskName: "确认执行范围",
    status: "waiting",
    requiresApproval: true,
  };
  let refresh: (() => void) | undefined;
  await page.routeWebSocket("**/v1/workbench/events", (socket) => {
    refresh = () => {
      socket.send(JSON.stringify({ type: "task-activity.changed" }));
    };
  });
  await page.route("**/v1/tasks/activity", (route) => route.fulfill({ json: { data: [task] } }));
  await page.goto("/p/codexly/board");
  const board = page.getByRole("region", { name: "任务看板" });
  const card = board.getByRole("listitem").filter({ hasText: task.taskName });
  await expect(card).toContainText("待审批");
  await expect.poll(() => typeof refresh).toBe("function");
  task.requiresApproval = false;
  refresh?.();
  await expect(card).toContainText("待回答");
  await expect(board.getByRole("heading", { name: "运行中 0" })).toBeVisible();
  task.status = "running";
  refresh?.();
  await expect(card).toContainText("运行中");
  await card.getByRole("button", { name: /打开任务/u }).click();
  await expect(page).toHaveURL(/\/p\/codexly\/t\/task-1$/u);
});

test("loads completed tasks with one aggregate request", async ({ page }) => {
  const requests: unknown[] = [];
  let perProjectRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).searchParams.get("completed") === "true") perProjectRequests++;
  });
  await page.route("**/v1/tasks/completed/query", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        data: [
          {
            id: "completed-api-task",
            projectId: "codexly",
            pinned: false,
            title: "聚合查询完成任务",
            updatedAt: "2026-09-13T00:00:00Z",
          },
          {
            id: "temporary-done",
            projectId: "temporary",
            pinned: false,
            title: "已完成临时会话",
            updatedAt: "2026-09-13T00:01:00Z",
          },
        ],
        nextCursor: null,
      },
    });
  });
  await page.goto("/p/codexly/board");
  await expect(page.getByText("聚合查询完成任务", { exact: true })).toBeVisible();
  expect(requests).toEqual([{ projectIds: ["temporary", "codexly", "superwork"] }]);
  expect(perProjectRequests).toBe(0);

  await page.getByRole("button", { name: /打开任务.*已完成临时会话/u }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/temporary/t/temporary-done");
});
