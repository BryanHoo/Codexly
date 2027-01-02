import type { WebSocketRoute } from "@playwright/test";
import { LAN_PAIRING_CODE } from "./fixtures/lan-access.js";
import { chooseBrowserAttachment } from "./fixtures/app-shell-request.js";
import { expect, test } from "./fixtures/server-workspace.js";

test("远端首发和续发丢失响应后核对原回执，附件已消费也不会重复投递 @cross-browser", async ({
  page,
  pair,
}) => {
  const path = pair.prefix + "/v1/projects/codexly/submissions";
  const sent: string[] = [];
  const receipts: string[] = [];
  await page.route(path, async (route) => {
    // 跑到真实服务器完成投递后才丢弃响应，模拟浏览器在返回途中断开。
    const result = await route.fetch();
    expect(result.status(), await result.text()).toBe(201);
    sent.push(route.request().headers()["idempotency-key"] ?? "");
    await route.abort();
  });
  await page.route(path + "/receipt", async (route) => {
    receipts.push(route.request().headers()["idempotency-key"] ?? "");
    await route.continue();
  });
  await page.goto(pair.route + "codexly");
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("远程首发");
  await chooseBrowserAttachment(page, "file", {
    name: "once.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("read once"),
  });
  for (const [index, text] of ["远程首发", "远程续发"].entries()) {
    await input.fill(text);
    const read = page.waitForResponse((response) => response.url() === path + "/receipt");
    await page.getByRole("button", { name: "提交", exact: true }).click();
    const result = await read;
    expect(result.status(), await result.text()).toBe(200);
    const { taskId } = (await result.json()) as { taskId: string };
    await expect(page).toHaveURL(pair.route + "codexly/t/" + taskId);
    await expect(page.getByText("流式回复完成", { exact: true })).toHaveCount(index + 1);
    await expect(input).toHaveValue("");
    const task = await page.request.get(pair.prefix + "/v1/projects/codexly/tasks/" + taskId);
    const { snapshot } = (await task.json()) as { snapshot: { turns: unknown[] } };
    expect(snapshot.turns).toHaveLength(index + 1);
  }
  expect(new Set(sent).size).toBe(2);
  expect(sent).toHaveLength(2);
  expect(receipts).toEqual(sent);
});

test("工作台断线后保留当前任务和草稿，握手恢复时再次核对未收到的回执", async ({ page, pair }) => {
  const path = pair.prefix + "/v1/projects/codexly/submissions";
  const socket = Promise.withResolvers<WebSocketRoute>();
  const release = Promise.withResolvers<undefined>();
  let connected = false;
  await page.routeWebSocket("**/v1/connections/*/v1/workbench/events", async (route) => {
    if (connected) await release.promise;
    connected = true;
    socket.resolve(route);
    route.connectToServer();
  });
  await page.goto(pair.route + "codexly/t/task-realtime");
  const remote = page.getByRole("region", { name: "书房 Mac" });
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.fill("在重连后确认");
  await (await socket.promise).close({ code: 1000 });
  try {
    await expect(remote).toContainText("离线");
    await expect(input).toHaveValue("在重连后确认");
    await expect(page.getByText("ACP 历史回复", { exact: true })).toBeVisible();
    // 两个网络请求都丢失，只有工作台恢复后才允许补查。项目消息流保持独立。
    let submitted = 0;
    await page.route(path, async (route) => {
      submitted++;
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await page.route(path + "/receipt", (route) => route.abort(), { times: 1 });
    const failed = page.waitForEvent(
      "requestfailed",
      (request) => request.url() === path + "/receipt",
    );
    await page.getByRole("button", { name: "提交", exact: true }).click();
    await failed;
    const recovered = page.waitForResponse((response) => response.url() === path + "/receipt");
    release.resolve(undefined);
    expect((await recovered).status()).toBe(200);
    await expect(remote).toContainText("在线");
    await expect(input).toHaveValue("");
    await expect(page.getByText("流式回复完成", { exact: true })).toBeVisible();
    expect(submitted).toBe(1);
  } finally {
    release.resolve(undefined);
  }
});

test("授权失效清理旧视图，重新配对恢复原任务，移除后不切到同 ID 的本机任务", async ({
  page,
  pair,
}) => {
  const socket = Promise.withResolvers<WebSocketRoute>();
  await page.routeWebSocket("**/v1/connections/*/v1/workbench/events", (route) => {
    socket.resolve(route);
    route.connectToServer();
  });
  await page.goto(pair.route + "codexly/t/task-realtime");
  const remote = page.getByRole("region", { name: "书房 Mac" });
  const history = page.getByText("ACP 历史回复", { exact: true });
  await expect(history).toBeVisible();
  await (await socket.promise).close({ code: 1008 });
  await expect(remote).toContainText("需重新配对");
  await expect(history).toHaveCount(0);
  await remote.getByRole("button", { name: "需重新配对" }).click();
  const settings = page.getByRole("region", { name: "全局设置" });
  const server = settings.getByRole("group", { name: "书房 Mac", exact: true });
  await server.getByRole("button", { name: "重新配对" }).click();
  await settings.getByLabel("访问密钥", { exact: true }).fill(LAN_PAIRING_CODE);
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  await page.route(pair.prefix + "/v1/projects/codexly/tasks/task-realtime?*", async (route) => {
    started.resolve(undefined);
    await release.promise;
    await route.continue();
  });
  try {
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    await expect(server).toContainText("在线");
    await page.keyboard.press("Escape");
    await started.promise;
    await expect(remote.getByRole("link", { name: /ACP 历史任务/u })).toBeVisible();
    // 新配对的可读范围可能不同，必须等新的任务快照，不能提前展示旧配对的历史。
    await expect(history).toHaveCount(0);
  } finally {
    release.resolve(undefined);
  }
  await expect(history).toBeVisible();
  const url = pair.origin + "/v1/connections";
  const { revision } = (await (await page.request.get(url)).json()) as { revision: string };
  const result = await page.request.patch(url, {
    headers: { origin: pair.origin },
    data: { revision, change: { type: "remove", id: pair.id } },
  });
  expect(result.ok(), await result.text()).toBe(true);
  await expect(page.getByText("服务器不可用", { exact: true })).toBeVisible();
  await expect(history).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "任务输入" })).toHaveCount(0);
  await page.getByRole("link", { name: /ACP 历史任务/u }).click();
  await expect(page).toHaveURL(pair.origin + "/p/codexly/t/task-realtime");
  await expect(history).toBeVisible();
});
