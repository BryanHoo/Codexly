import { expect, test } from "./fixtures/server-workspace.js";

test("同 ID 计划切换筛选仍在原主机保存，删除前显示来源 @cross-browser", async ({ page, pair }) => {
  const id = crypto.randomUUID();
  const path = "/v1/acp/plans/" + id;
  for (const base of [pair.origin, pair.prefix]) {
    const result = await page.request.put(base + path, {
      headers: { origin: pair.origin, "idempotency-key": crypto.randomUUID() },
      data: {
        expectedRevision: 0,
        expectedStateRevision: 0,
        resources: [],
        definition: {
          name: "同名巡检",
          projectId: "codexly",
          engine: "codex",
          values: {},
          enabled: false,
          schedule: { type: "once", atUnixMs: Date.now() + 3_600_000 },
          prompt: { type: "prompt", text: "检查项目", attachments: [], skills: [] },
        },
      },
    });
    expect(result.ok(), await result.text()).toBe(true);
  }
  await page.goto(pair.origin + "/p/codexly/scheduled");
  const list = page.locator(".scheduled-task-list");
  const rows = list.getByRole("button", { name: "同名巡检", exact: true });
  await expect(rows).toHaveCount(2);
  const remote = list.locator(".scheduled-task-row").filter({ hasText: "书房 Mac · Codexly" });
  await remote.getByRole("button", { name: "同名巡检", exact: true }).click();
  const editor = page.getByRole("region", { name: "编辑计划" });
  await expect(editor).toContainText("书房 Mac");
  const name = editor.getByRole("textbox", { name: "计划名称" });
  await name.fill("远程巡检");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => editor.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1);
  await expect
    .poll(() => list.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1);
  const filter = list.getByRole("combobox", { name: "筛选服务器" });
  await filter.click();
  await page.getByRole("option", { name: "本机", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(name).toHaveValue("远程巡检");
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith(path),
  );
  await editor.getByRole("button", { name: "保存计划" }).click();
  const response = await saved;
  expect(response.url()).toBe(pair.prefix + path);
  expect(response.ok(), await response.text()).toBe(true);
  await filter.click();
  await page.getByRole("option", { name: "全部服务器" }).click();
  await remote.getByRole("button", { name: "任务操作 · 远程巡检", exact: true }).click();
  await page.getByRole("menuitem", { name: "删除计划" }).click();
  const confirm = page.getByRole("dialog", { name: "删除此计划？" });
  await expect(confirm).toContainText("书房 Mac · 远程巡检");
  await confirm.getByRole("button", { name: "删除计划" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(remote).toHaveCount(0);
  expect((await page.request.get(pair.prefix + path)).status()).toBe(404);
  expect(await (await page.request.get(pair.origin + path)).json()).toMatchObject({
    revision: 1,
    definition: { name: "同名巡检" },
  });
});

test("从远端新建计划并立即运行，历史记录仅回到该服务器的聊天", async ({ page, pair }) => {
  await page.goto(pair.route + "codexly/scheduled");
  await expect(
    page.getByRole("region", { name: "书房 Mac" }).getByRole("link", { name: /ACP 历史任务/u }),
  ).toBeVisible();
  await page.getByRole("button", { name: "新建计划", exact: true }).click();
  await page.getByRole("menuitem", { name: "书房 Mac", exact: true }).click();
  const editor = page.getByRole("region", { name: "新建计划" });
  await expect(editor).toContainText("书房 Mac");
  await expect(editor.getByRole("combobox", { name: "项目", exact: true })).toHaveValue("codexly");
  await editor.getByRole("textbox", { name: "计划名称" }).fill("书房巡检");
  await editor.getByRole("textbox", { name: "任务输入" }).fill("检查书房项目");
  await editor.getByRole("button", { name: "保存计划" }).click();
  await expect(page.getByRole("button", { name: "书房巡检", exact: true })).toBeVisible();
  const run = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/run"),
  );
  await page.getByRole("button", { name: "立即运行", exact: true }).click();
  const response = await run;
  expect(response.url()).toContain(pair.prefix + "/v1/acp/plans/");
  expect(response.ok(), await response.text()).toBe(true);
  await page.getByRole("button", { name: "打开任务", exact: true }).click();
  await expect(page).toHaveURL((url) => url.href.startsWith(pair.route + "codexly/t/"));
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
  expect(await (await page.request.get(pair.origin + "/v1/acp/plans")).json()).toMatchObject({
    data: [],
  });
});
