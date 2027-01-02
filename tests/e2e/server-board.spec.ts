import { expect, test } from "./fixtures/server-workspace.js";

test("同名看板卡片分别定位原任务，筛选和新建沿用目标主机 @cross-browser", async ({
  page,
  pair,
}) => {
  await page.goto(pair.origin + "/p/codexly/board");
  const board = page.getByRole("region", { name: "任务看板" });
  const completed = board.getByRole("list", { name: "已完成 2" });
  const card = completed.getByRole("listitem").filter({ hasText: "书房 Mac · Codexly" });
  await expect(completed.getByRole("listitem")).toHaveCount(2);
  await expect(card.getByRole("button", { name: /打开任务/u })).toHaveAccessibleDescription(
    "书房 Mac · Codexly",
  );
  const copied = page.waitForResponse((r) => r.url().endsWith("/session-id"));
  await card.getByRole("button", { name: /复制任务/u }).click();
  expect((await copied).url()).toBe(
    pair.prefix + "/v1/projects/codexly/tasks/task-realtime/session-id",
  );
  await board.getByRole("combobox", { name: "筛选服务器" }).click();
  await page.getByRole("option", { name: "书房 Mac", exact: true }).click();
  await expect(board.getByRole("list", { name: "已完成 1" })).toBeVisible();
  await expect(board).not.toContainText("本机 · Codexly");
  await board.getByRole("button", { name: /打开任务/u }).click();
  await expect(page).toHaveURL(pair.route + "codexly/t/task-realtime");
  await expect(page.getByText("ACP 历史回复", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "任务看板" }).click();
  await board.getByRole("combobox", { name: "项目过滤" }).click();
  await page.getByRole("option", { name: "本机 · Codexly", exact: true }).click();
  await expect(board.getByRole("list", { name: "已完成 1" })).toContainText("本机 · Codexly");
  await board.getByRole("button", { name: "新建任务" }).click();
  await expect(page).toHaveURL(pair.origin + "/p/codexly");
});

test("远端待办从聚合看板恢复，编辑后发送不会在本机创建会话", async ({ page, pair }) => {
  await page.goto(pair.route + "codexly");
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("书房的待办");
  await page.getByRole("button", { name: "更多发送操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "保存为待办", exact: true }).click();
  await expect(page.getByRole("button", { name: "待办 1", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "任务看板" }).click();
  const board = page.getByRole("region", { name: "任务看板" });
  const todo = board.getByRole("listitem").filter({ hasText: "书房的待办" });
  await expect(todo).toContainText("书房 Mac · Codexly");
  await todo.getByRole("button", { name: /打开待办/u }).click();
  await expect(page).toHaveURL((url) => url.href.startsWith(pair.route + "codexly/todo/"));
  await expect(input).toHaveText("书房的待办");
  await input.fill("继续在书房执行");
  const sent = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/submissions"),
  );
  await page.getByRole("button", { name: "提交", exact: true }).click();
  const response = await sent;
  expect(response.url()).toBe(pair.prefix + "/v1/projects/codexly/submissions");
  expect(response.ok(), await response.text()).toBe(true);
  const { taskId } = (await response.json()) as { taskId: string };
  await expect(page).toHaveURL(pair.route + "codexly/t/" + taskId);
  expect(
    (await page.request.get(pair.origin + "/v1/projects/codexly/tasks/" + taskId)).status(),
  ).toBe(404);
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
});
