import { createCheckFile, expect, test } from "./fixtures/server-workspace.js";

test("跨服务器搜索保留同名任务、按来源筛选并定位到原服务的历史 @cross-browser", async ({
  page,
  pair,
}) => {
  await page.goto(pair.origin + "/p/codexly/t/task-realtime");
  const remote = page.getByRole("region", { name: "书房 Mac" });
  await expect(remote.getByRole("link", { name: /ACP 历史任务/u })).toBeVisible();
  await page.getByRole("button", { name: "全局搜索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  const input = dialog.getByRole("combobox", { name: "全局搜索" });
  await input.fill("历史");
  const tasks = dialog.getByRole("group", { name: "任务", exact: true });
  await expect(tasks.getByRole("option", { name: /本机 · Codexly/u })).toBeVisible();
  await expect(tasks.getByRole("option", { name: /书房 Mac · Codexly/u })).toBeVisible();
  await dialog.getByRole("combobox", { name: "筛选服务器" }).click();
  await page.getByRole("option", { name: "书房 Mac", exact: true }).click();
  await expect(tasks.getByRole("option")).toHaveCount(1);
  await dialog.getByRole("button", { name: "历史记录", exact: true }).click();
  const matched = dialog.getByRole("option", { name: /书房 Mac · Codexly ACP 历史输入/u });
  await expect(matched).toHaveAttribute("aria-selected", "true");
  const response = page.waitForResponse((r) => r.url().includes("/search-occurrences?"));
  await dialog.getByRole("button", { name: "消息中的匹配位置" }).click();
  expect((await response).url()).toContain(
    pair.prefix + "/v1/projects/codexly/tasks/task-realtime/",
  );
  await dialog.getByRole("button", { name: /ACP 历史输入/u }).click();
  await expect(page).toHaveURL(pair.route + "codexly/t/task-realtime");
  await expect(page.getByText("搜索命中位置")).toBeVisible();
  await page
    .getByRole("region", { name: "本机", exact: true })
    .getByRole("link", { name: /ACP 历史任务/u })
    .click();
  await expect(page).toHaveURL(pair.origin + "/p/codexly/t/task-realtime");
  await expect(page.getByText("搜索命中位置")).toHaveCount(0);
});

test("跨服务器文件搜索在独立窗口打开，保存只落到原文件", async ({ page, pair }) => {
  const [local, remote] = await Promise.all([
    createCheckFile(page.request, pair.origin, pair.origin),
    createCheckFile(page.request, pair.origin, pair.prefix),
  ]);
  await page.goto(pair.origin + "/p/codexly/t/task-realtime");
  await expect(
    page.getByRole("region", { name: "书房 Mac" }).getByRole("link", { name: /ACP 历史任务/u }),
  ).toBeVisible();
  await page.getByRole("button", { name: "全局搜索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  await dialog.getByRole("button", { name: "项目文件", exact: true }).click();
  await dialog.getByRole("combobox", { name: "全局搜索" }).fill("check.txt");
  await expect(dialog.getByRole("option")).toHaveCount(2);
  const window = page.waitForEvent("popup");
  await dialog.getByRole("option", { name: /书房 Mac/u }).click();
  const popup = await window;
  await expect(popup).toHaveURL((url) => url.href.startsWith(pair.route + "codexly/file?"));
  const editor = popup.getByRole("textbox", { name: "check.txt" });
  await editor.click();
  await popup.keyboard.insertText("跨服务文件检索");
  await popup.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(async () => (await remote()).content).toBe("跨服务文件检索");
  expect((await local()).content).toBe("");
  await popup.close();
  await expect(page).toHaveURL(pair.origin + "/p/codexly/t/task-realtime");
});

test("聚合搜索仅给仍有下一页的服务器传回自己的游标", async ({ page, pair }) => {
  const requests: (string | null)[] = [];
  await page.route("**/v1/search/tasks?*", async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get("cursor");
    const remote = url.href.startsWith(pair.prefix);
    requests.push(cursor);
    const task = {
      id: "task-realtime",
      pinned: false,
      projectId: "codexly",
      title: cursor ? "书房的续页" : "两台机器的首页",
      updatedAt: "2026-07-26T07:00:00.000Z",
    };
    await route.fulfill({
      json: {
        data: [{ snippet: "", task }],
        nextCursor: remote && cursor === null ? "remote-page" : null,
      },
    });
  });
  await page.goto(pair.origin + "/p/codexly");
  await expect(
    page.getByRole("region", { name: "书房 Mac" }).getByRole("link", { name: /ACP 历史任务/u }),
  ).toBeVisible();
  await page.getByRole("button", { name: "全局搜索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  await dialog.getByRole("button", { name: "任务", exact: true }).click();
  await dialog.getByRole("combobox", { name: "全局搜索" }).fill("机器");
  await expect(dialog.getByRole("option")).toHaveCount(2);
  await dialog.getByRole("button", { name: "下一页" }).click();
  await expect(dialog.getByRole("option", { name: /书房的续页 书房 Mac/u })).toBeVisible();
  await expect(dialog.getByRole("option")).toHaveCount(1);
  expect(requests).toEqual([null, null, "remote-page"]);
  await dialog.getByRole("button", { name: "上一页" }).click();
  await expect(dialog.getByRole("option")).toHaveCount(2);
});
