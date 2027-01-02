import { LAN_PAIRING_CODE } from "./fixtures/lan-access.js";
import { chooseBrowserAttachment } from "./fixtures/app-shell-request.js";
import { expect, test } from "./fixtures/server-workspace.js";

const historyPath = "/v1/projects/codexly/tasks/task-realtime";

test("本机与直连服务器同 ID 任务分屏，草稿、续发和改名互相独立 @cross-browser", async ({
  page,
  pair,
}) => {
  await page.setViewportSize({ width: 1450, height: 900 });
  await page.goto(pair.origin + "/p/codexly/t/task-realtime");
  const local = page.getByRole("region", { name: "本机", exact: true });
  const remote = page.getByRole("region", { name: "书房 Mac" });
  await expect(local.getByRole("link", { name: /ACP 历史任务/u })).toHaveAttribute(
    "href",
    "/p/codexly/t/task-realtime",
  );
  await remote.getByRole("button", { name: "书房 Mac" }).click();
  await expect(remote.getByRole("link")).toHaveCount(0);
  await remote.getByRole("button", { name: "书房 Mac" }).click();
  await remote.getByRole("link", { name: /ACP 历史任务/u }).hover();
  await remote.getByRole("button", { name: "打开 ACP 历史任务 的操作菜单" }).click();
  await page.getByRole("menuitem", { name: "添加到分屏" }).click();
  const [left, right] = [page.getByRole("main").first(), page.getByRole("main").nth(1)];
  await expect(right).toContainText("书房 Mac");
  await expect(right.getByRole("button", { name: "选择打开方式" })).toHaveCount(0);
  await left.getByRole("button", { name: "展开输入框" }).click();
  const localInput = left.getByRole("textbox", { name: "任务输入" });
  await localInput.fill("本机未发送的草稿");
  await right.getByRole("button", { name: "展开输入框" }).click();
  const remoteInput = right.getByRole("textbox", { name: "任务输入" });
  await expect(remoteInput).toHaveValue("");
  await remoteInput.fill("只发给书房的消息");
  await right.getByRole("button", { name: "提交", exact: true }).click();
  await expect(right.getByText("流式回复完成", { exact: true })).toBeVisible();
  await expect(left.getByText("流式回复完成", { exact: true })).toHaveCount(0);
  await right.getByRole("button", { name: "重命名任务 ACP 历史任务" }).click();
  const dialog = page.getByRole("dialog", { name: "重命名任务" });
  await dialog.getByRole("textbox", { name: "任务名称" }).fill("远端改名");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(right.getByRole("heading", { name: "远端改名" })).toBeVisible();
  await expect(left.getByRole("heading", { name: "ACP 历史任务" })).toBeVisible();
  await expect(localInput).toHaveValue("本机未发送的草稿");
  const read = async (base: string) =>
    (await (await page.request.get(base + historyPath)).json()) as {
      snapshot: { title: string; turns: unknown[] };
    };
  const original = await read(pair.origin);
  const changed = await read(pair.prefix);
  expect(original.snapshot.title).toBe("ACP 历史任务");
  expect(original.snapshot.turns).toHaveLength(1);
  expect(changed.snapshot.title).toBe("远端改名");
  expect(changed.snapshot.turns).toHaveLength(2);
});

test("远端项目新建、设备附件、刷新恢复和临时会话沿用原服务器 @cross-browser", async ({
  page,
  pair,
}) => {
  await page.goto(pair.origin + "/p/codexly");
  const remote = page.getByRole("region", { name: "书房 Mac" });
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("本机项目草稿");
  await remote.getByRole("button", { name: "在 Codexly 中新建任务" }).click();
  await expect(page).toHaveURL(pair.route + "codexly");
  await expect(input).toHaveValue("");
  await chooseBrowserAttachment(page, "file", {
    name: "remote.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("paired host"),
  });
  await input.fill("仅在远端读取附件");
  const sent = page.waitForResponse(
    (r) => r.url() === pair.prefix + "/v1/projects/codexly/submissions",
  );
  await page.getByRole("button", { name: "提交", exact: true }).click();
  const result = await sent;
  expect(result.status(), await result.text()).toBe(201);
  const { taskId } = (await result.json()) as { taskId: string };
  await expect(page).toHaveURL(pair.route + "codexly/t/" + taskId);
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("main")).toContainText("remote.txt");
  expect(
    (await page.request.get(pair.origin + "/v1/projects/codexly/tasks/" + taskId)).status(),
  ).toBe(404);
  await page.getByRole("link", { name: "新建任务" }).click();
  await expect(page).toHaveURL(pair.route + "temporary");
  await input.fill("远端临时聊天");
  const created = page.waitForResponse(
    (r) => r.url() === pair.prefix + "/v1/temporary/submissions",
  );
  await page.getByRole("button", { name: "提交", exact: true }).click();
  const response = await created;
  expect(response.status(), await response.text()).toBe(201);
  const temporary = (await response.json()) as { taskId: string };
  await expect(page).toHaveURL(pair.route + "temporary/t/" + temporary.taskId);
  await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
  await page
    .getByRole("region", { name: "本机", exact: true })
    .getByRole("button", { name: "在 Codexly 中新建任务" })
    .click();
  await expect(input).toHaveValue("本机项目草稿");
});

test("远端审批通过原服务处理，拒绝后可继续在本机查看历史", async ({ page, pair }) => {
  const result = await page.request.post(pair.prefix + "/v1/projects/codexly/tasks", {
    headers: { origin: pair.origin, "idempotency-key": crypto.randomUUID() },
    data: { engine: "acp-fixture" },
  });
  expect(result.ok(), await result.text()).toBe(true);
  const {
    task: { id },
  } = (await result.json()) as { task: { id: string } };
  await page.goto(pair.route + "codexly/t/" + id);
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("双端审批");
  await page.getByRole("button", { name: "提交", exact: true }).click();
  const resolving = page.waitForResponse((r) => r.url().endsWith("/resolve"));
  await page.getByRole("button", { name: "本次拒绝" }).click();
  expect((await resolving).url()).toContain(pair.prefix + "/v1/projects/codexly/tasks/" + id);
  await expect(page.getByText("审批结果 deny", { exact: true })).toBeVisible();
  await page
    .getByRole("region", { name: "本机", exact: true })
    .getByRole("link", { name: /ACP 历史任务/u })
    .click();
  await expect(page.getByText("ACP 历史回复", { exact: true })).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText("审批结果 deny");
});

test("同名远端文件保存前拦截跨服务器导航，保存只修改原服务", async ({ page, pair }) => {
  const files = "/v1/projects/codexly/files/";
  const create = async (origin: string) => {
    const projects = await page.request.get(origin + "/v1/projects");
    const {
      data: [
        {
          roots: [{ path: rootPath }],
        },
      ],
    } = (await projects.json()) as { data: [{ roots: [{ path: string }] }] };
    const base = origin + files;
    const result = await page.request.post(base + "create", {
      headers: { origin: pair.origin, "idempotency-key": crypto.randomUUID() },
      params: { rootPath },
      data: { parentPath: null, type: "file", name: "check.txt" },
    });
    expect(result.ok(), await result.text()).toBe(true);
    return async () =>
      (await (
        await page.request.get(base + "text", { params: { rootPath, path: "check.txt" } })
      ).json()) as { content: string };
  };
  const [local, remote] = await Promise.all([create(pair.origin), create(pair.prefix)]);
  await page.goto(pair.route + "codexly/t/task-realtime");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await page.getByRole("treeitem", { name: "check.txt", exact: true }).click();
  const content = page.getByRole("textbox", { name: "check.txt" });
  await content.click();
  await page.keyboard.insertText("来自远端的更改");
  const link = page
    .getByRole("region", { name: "本机", exact: true })
    .getByRole("link", { name: /ACP 历史任务/u });
  await link.click();
  const guard = page.getByRole("dialog", { name: "切换项目前保存更改？" });
  await guard.getByRole("button", { name: "取消", exact: true }).last().click();
  await expect(content).toContainText("来自远端的更改");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(async () => (await remote()).content).toBe("来自远端的更改");
  expect((await local()).content).toBe("");
  await link.click();
  await expect(page).toHaveURL(pair.origin + "/p/codexly/t/task-realtime");
});

test("本机页面和后端都退出后，远端已受理的回合和队列仍在", async ({ page, pair, request }) => {
  await page.goto(pair.route + "codexly/t/task-realtime");
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("等待中断");
  await page.getByRole("button", { name: "提交", exact: true }).click();
  await expect(page.getByText("正在处理", { exact: true })).toBeVisible();
  await input.fill("只能在书房排队");
  const queued = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url() === pair.prefix + historyPath + "/queue",
  );
  await page.getByRole("button", { name: "排队消息" }).click();
  expect((await queued).ok()).toBe(true);
  expect(await (await request.get(pair.origin + historyPath + "/queue")).json()).toMatchObject({
    data: [],
  });
  await page.close();
  await pair.stopLocal();
  // 直接登录远端，从另一条会话检查，避免从已关闭查看端的缓存读取。
  const login = await request.post(pair.remote + "/v1/access/pair", {
    headers: { origin: pair.remote },
    data: { code: LAN_PAIRING_CODE },
  });
  expect(login.status()).toBe(200);
  const task = pair.remote + historyPath;
  const state = (await (await request.get(task)).json()) as {
    snapshot: { turns: { id: string; status: string }[] };
  };
  const turn = state.snapshot.turns.at(-1);
  expect(turn?.status).toBe("running");
  expect(await (await request.get(task + "/queue")).json()).toMatchObject({
    data: [{ text: "只能在书房排队" }],
  });
  const stop = await request.post(task + "/turns/" + String(turn?.id) + "/interrupt", {
    headers: { origin: pair.remote, "idempotency-key": crypto.randomUUID() },
    data: { taskId: "task-realtime" },
  });
  expect(stop.ok(), await stop.text()).toBe(true);
});
