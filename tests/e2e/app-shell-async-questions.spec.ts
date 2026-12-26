import { selectComposerSetting } from "./fixtures/composer-settings.js";
import {
  taskSnapshotRoute,
  expect,
  parseRequestRecord,
  taskSnapshot,
  taskSnapshotResponse,
  test,
} from "./fixtures/app-shell.js";
import { expectComposerSelection } from "./app-shell-settings-navigation.test-support.js";

test("blocks repeat answers when delivery is unconfirmed", async ({ page }) => {
  let answering = false;
  let deliveries = 0;
  const group = () => ({
    id: "uncertain",
    turnId: "turn-1",
    createdAt: "2026-09-12T00:00:00.000Z",
    status: answering ? "answering" : "pending",
    questions: [{ title: "范围", options: ["当前文件"] }],
  });
  await page.route("**/tasks/task-1/async-questions", (route) =>
    route.fulfill({ json: { data: [group()] } }),
  );
  await page.route("**/tasks/task-1/async-questions/uncertain/answer", (route) => {
    deliveries += 1;
    answering = true;
    return route.fulfill({
      status: 409,
      json: { code: "SUBMISSION_OUTCOME_UNKNOWN", message: "Delivery unknown", retryable: false },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  const dock = page.getByRole("region", { name: "待回答问题" });
  await dock.getByRole("button", { name: "发送回答" }).click();
  await expect(dock.getByRole("status")).toContainText("投递结果尚未确认");
  await expect(dock.getByRole("button", { name: "发送回答" })).toBeDisabled();
  await expect(dock.getByRole("button", { name: "关闭问题", exact: true })).toBeDisabled();
  await page.reload();
  await expect(dock.getByRole("button", { name: "发送回答" })).toBeDisabled();
  expect(deliveries).toBe(1);
});

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`answers asynchronous questions while running at ${String(viewport.width)}px @cross-browser`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const submitted: Record<string, unknown>[] = [];
    const settingsUpdates: Record<string, unknown>[] = [];
    let answered = false;
    const question = {
      id: "async-1",
      type: "message",
      role: "assistant",
      phase: "commentary",
      text: "fallback question text",
      questions: [
        { title: "选择范围", options: ["当前文件", "整个项目"] },
        { title: "补充要求", options: null },
      ],
    };
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        json: {
          ...taskSnapshotResponse,
          snapshot: {
            ...taskSnapshot,
            status: "running",
            threadConfiguration: { model: "gpt-5.6-terra", reasoningEffort: "low" },
            turns: [
              { ...taskSnapshot.turns[0], status: "running", completedAt: null, items: [question] },
            ],
          },
        },
      }),
    );
    await page.route("**/v1/projects/codexly/tasks/task-1/settings-and-defaults", async (route) => {
      settingsUpdates.push(parseRequestRecord(route.request().postData()));
      await route.fallback();
    });
    const group = {
      id: "stable-question-1",
      turnId: "turn-1",
      questions: question.questions,
      createdAt: "2026-09-12T00:00:00.000Z",
      status: "pending",
    };
    await page.route("**/tasks/task-1/async-questions", (route) =>
      route.fulfill({ json: { data: answered ? [] : [group] } }),
    );
    await page.route("**/tasks/task-1/async-questions/stable-question-1/answer", async (route) => {
      submitted.push(parseRequestRecord(route.request().postData()));
      if (submitted.length === 1) {
        await route.fulfill({
          status: 502,
          json: { code: "PROVIDER_ERROR", message: "Retry answer", retryable: true },
        });
      } else {
        answered = true;
        await route.fulfill({
          json: {
            question: { ...group, status: "answered" },
            input: {
              type: "prompt",
              text: "选择范围\n整个项目\n\n补充要求\n保留测试",
              attachments: [],
              skills: [],
            },
            messageId: "server-message-1",
            turnId: "turn-1",
            turn: null,
            checkpoint: taskSnapshotResponse.checkpoint,
          },
        });
      }
    });
    await page.goto("/p/codexly/t/task-1");
    const dock = page.getByRole("region", { name: "待回答问题" });
    await expect(dock).toBeVisible();
    const inputBounds = await page
      .getByRole("textbox", { name: "任务输入" })
      .locator("xpath=ancestor::form")
      .boundingBox();
    const dockBounds = await dock.boundingBox();
    if (inputBounds === null || dockBounds === null)
      throw new Error("Missing question panel bounds");
    expect(dockBounds.x).toBeCloseTo(inputBounds.x, 0);
    expect(dockBounds.width).toBeCloseTo(inputBounds.width, 0);
    expect(inputBounds.y - dockBounds.y - dockBounds.height).toBeGreaterThanOrEqual(0);
    expect(inputBounds.y - dockBounds.y - dockBounds.height).toBeLessThanOrEqual(12);
    await expect(dock.getByRole("button", { name: "关闭问题", exact: true })).toBeEnabled();
    await expectComposerSelection(page, "GPT-5.6 Terra", "low");
    await expect(dock.getByRole("radio", { name: "当前文件", exact: true })).toBeChecked();
    expect(submitted).toHaveLength(0);
    await expect(dock.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
    await dock.getByRole("radio", { name: "整个项目", exact: true }).check();
    await dock.getByRole("button", { name: "下一题", exact: true }).click();
    await expect(dock.getByRole("button", { name: "发送回答" })).toBeDisabled();
    await dock.getByRole("textbox", { name: "回答：补充要求" }).fill("保留测试");
    await selectComposerSetting(page.getByRole("button", { name: "批准模式" }), "auto-review");
    await expect.poll(() => settingsUpdates.length).toBe(1);
    expect(settingsUpdates[0]?.["settings"]).toMatchObject({
      approvalsReviewer: "auto_review",
      model: "gpt-5.6-terra",
      reasoningEffort: "low",
    });
    await page.screenshot({
      path: testInfo.outputPath(`async-questions-${String(viewport.width)}.png`),
    });
    expect(await dock.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await dock.getByRole("button", { name: "发送回答" }).click();
    await expect(page.locator('[data-toast][data-type="error"]')).toHaveText("Retry answer");
    await expect(dock.getByRole("textbox", { name: "回答：补充要求" })).toHaveValue("保留测试");
    await dock.getByRole("button", { name: "发送回答" }).click();
    await expect(dock).toHaveCount(0);
    // 回答已成为运行回合中的用户消息，下一段助手输出尚未到达时仍要保持唯一运行提示。
    const running = page.getByLabel("AI 回复正在运行", { exact: true });
    await expect(running).toHaveCount(1);
    await expect(running).toBeVisible();
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toMatchObject({
      answers: ["整个项目", "保留测试"],
    });
  });

  test(`dismisses unanswered asynchronous questions at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const submitted: string[] = [];
    const questionIds = ["async-dismiss"];
    const dismissed = new Set<string>();
    const groups = () =>
      questionIds
        .filter((id) => !dismissed.has(id))
        .map((id) => ({
          id,
          turnId: "turn-1",
          questions: [{ title: "补充要求", options: null }],
          createdAt: "2026-09-12T00:00:00.000Z",
          status: "pending",
        }));
    await page.route("**/tasks/task-1/async-questions", (route) =>
      route.fulfill({ json: { data: groups() } }),
    );
    await page.route("**/tasks/task-1/async-questions/dismiss", (route) => {
      const body = parseRequestRecord(route.request().postData());
      for (const id of body["ids"] as string[]) dismissed.add(id);
      return route.fulfill({ json: { data: groups() } });
    });
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        json: {
          ...taskSnapshotResponse,
          snapshot: {
            ...taskSnapshot,
            status: "running",
            turns: [
              {
                ...taskSnapshot.turns[0],
                status: "running",
                completedAt: null,
                items: questionIds.map((id) => ({
                  id,
                  type: "message",
                  role: "assistant",
                  text: "补充要求",
                  questions: [{ title: "补充要求", options: null }],
                })),
              },
            ],
          },
        },
      }),
    );
    await page.route("**/tasks/task-1/async-questions/*/answer", (route) => {
      submitted.push(route.request().postData() ?? "");
      return route.fulfill({ json: { status: "accepted", taskId: "task-1", turnId: "turn-1" } });
    });
    await page.goto("/p/codexly/t/task-1");
    const dock = page.getByRole("region", { name: "待回答问题" });
    await expect(dock).toBeVisible();
    await expect(dock.getByRole("button", { name: "发送回答" })).toBeDisabled();
    await dock.getByRole("button", { name: "关闭问题", exact: true }).click();
    await expect(dock).toHaveCount(0);
    expect(submitted).toHaveLength(0);
    await page.goto("/temporary");
    await page.goto("/p/codexly/t/task-1");
    await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
    await expect(dock).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
    await expect(dock).toHaveCount(0);
    expect(submitted).toHaveLength(0);
    questionIds.push("async-new");
    await page.reload();
    await expect(dock).toBeVisible();
    await expect(dock).toContainText("待回答 · 1 组");
    await dock.getByRole("button", { name: "关闭问题", exact: true }).click();
    await page.reload();
    await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
    await expect(dock).toHaveCount(0);
    expect(submitted).toHaveLength(0);
  });
}
