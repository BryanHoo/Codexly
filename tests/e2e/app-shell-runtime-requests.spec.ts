import type { WebSocketRoute } from "@playwright/test";
import {
  taskSnapshotRoute,
  expect,
  taskSnapshot,
  taskSnapshotResponse,
  test,
} from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

// 本文件使用固定快照。订阅必须与快照属于同一事件会话，否则前端会按设计暂停审批。
test.beforeEach(async ({ page }, testInfo) => {
  if (testInfo.title.includes("@smoke")) return;
  await page.routeWebSocket("**/v1/projects/codexly/events?*", (socket) => {
    socket.send(
      JSON.stringify({
        type: "connection.ready",
        version: 3,
        sessionId: taskSnapshotResponse.checkpoint.sessionId,
        latestSequence: 0,
      }),
    );
  });
});

test("restores network approvals from the task snapshot after refresh", async ({ page }) => {
  let resolutionCount = 0;
  const pendingRequest = {
    availableDecisions: ["allow", "deny"],
    command: "pnpm check",
    createdAt: "2026-07-23T00:00:00.000Z",
    cwd: "/workspace/Codexly",
    expiresAt: null,
    itemId: "command-approval-1",
    kind: "command",
    networkAccess: { host: "api.example.com", protocol: "https" },
    projectId: "codexly",
    reason: "需要执行检查",
    requestId: "string:snapshot-request",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "command_approval",
  };
  await page.route(
    "**/v1/projects/codexly/tasks/task-1/pending-requests/*/resolve",
    async (route) => {
      resolutionCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await route.fulfill({
        contentType: "application/json",
        json: { request: { ...pendingRequest, status: "resolved" } },
      });
    },
  );
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: { ...taskSnapshot, pendingRequests: [pendingRequest], status: "running" },
      },
    });
  });

  await page.goto("/p/codexly/t/task-1");
  const approval = page.getByRole("region", { name: "网络访问审批请求" });
  await expect(approval).toBeVisible();
  await expect(approval).toContainText("api.example.com");
  await expect(approval).toContainText("HTTPS");

  await page.reload();
  await expect(page.getByRole("region", { name: "网络访问审批请求" })).toBeVisible();
  const allow = page.getByRole("button", { exact: true, name: "允许" });
  await expect(allow).toBeEnabled();
  await expect(allow).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => resolutionCount).toBe(1);
  await expect(allow).toBeDisabled();
});

test("keeps user input above the composer and locks answers during submission at 390px @cross-browser", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pendingRequest = {
    createdAt: "2026-07-23T00:00:00.000Z",
    expiresAt: null,
    itemId: "user-input-1",
    projectId: "codexly",
    questions: [
      {
        header: "执行模式",
        id: "mode",
        isOther: false,
        isSecret: false,
        options: [
          { description: "继续实现", label: "继续" },
          { description: "停止当前工作", label: "停止" },
        ],
        prompt: "下一步怎么处理？",
        type: "choice",
      },
    ],
    requestId: "string:user-input-1",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "user_input",
  };
  await page.route(
    "**/v1/projects/codexly/tasks/task-1/pending-requests/*/resolve",
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await route.fulfill({
        contentType: "application/json",
        json: { request: { ...pendingRequest, status: "resolved" } },
      });
    },
  );
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: { ...taskSnapshot, pendingRequests: [pendingRequest], status: "running" },
      },
    });
  });

  await page.goto("/p/codexly/t/task-1");
  const dock = page.locator('[data-slot="pending-request-dock"]');
  await expect(dock).toBeVisible();
  await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
  // 在同一次布局中读取同一窗格内的两个位置，避免异步加载在两次测量之间移动底栏。
  const layout = await dock.evaluate((element) => {
    const composer = element
      .closest("[data-split-pane]")
      ?.querySelector("[data-prompt-skill-editor]");
    if (!composer) throw new Error("Missing task composer");
    return {
      dockBottom: element.getBoundingClientRect().bottom,
      composerTop: composer.getBoundingClientRect().top,
      overflows: element.scrollWidth > element.clientWidth,
    };
  });
  expect(layout.dockBottom).toBeLessThanOrEqual(layout.composerTop);
  expect(layout.overflows).toBe(false);
  await expect(page.locator('[data-slot="questionnaire"]')).toHaveCount(1);
  const continueAnswer = page.getByRole("radio", { name: /继续/ });
  const stopAnswer = page.getByRole("radio", { name: /停止/ });
  await continueAnswer.check();
  await page.getByRole("button", { name: "提交回答" }).click();

  await expect(continueAnswer).toBeDisabled();
  await expect(stopAnswer).toBeDisabled();
});

test("sends a Codex ACP custom answer from the original question card @cross-browser", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const stringField = {
    type: "string",
    description: null,
    defaultValue: null,
    required: false,
    format: null,
    minLength: null,
    maxLength: null,
  };
  const pendingRequest = {
    acp: true,
    codexAsyncQuestion: true,
    createdAt: "2026-11-25T00:00:00.000Z",
    expiresAt: null,
    fields: [
      {
        id: "question_0",
        type: "select",
        title: "下一步做什么？",
        description: null,
        defaultValue: null,
        required: false,
        options: [
          { label: "继续", value: "继续" },
          { label: "None of the above", value: "None of the above" },
        ],
      },
      { ...stringField, id: "question_0_note", title: "Additional answer or note" },
      { ...stringField, id: "question_1", title: "哪个任务失败了？" },
    ],
    itemId: "acp:elicitation:question-1",
    message: "Codex keeps working while you answer.",
    mode: "form",
    projectId: "codexly",
    requestId: "question-1",
    serverName: "Codex",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "mcp_elicitation",
  };
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        ...taskSnapshotResponse,
        snapshot: { ...taskSnapshot, pendingRequests: [pendingRequest], status: "running" },
      },
    }),
  );
  const resolveRoute = "**/v1/projects/codexly/tasks/task-1/pending-requests/*/resolve";
  await page.route(resolveRoute, (route) =>
    route.fulfill({
      json: { request: { ...pendingRequest, status: "resolved" } },
    }),
  );

  await page.goto("/p/codexly/t/task-1");
  const card = page.getByRole("region", { name: "待回答问题" });
  await expect(card.getByRole("radio", { name: "继续" })).toBeChecked();
  await expect(card.getByRole("button", { name: "拒绝" })).toHaveCount(0);
  await card.getByRole("textbox", { name: "回答：下一步做什么？" }).fill("先查日志");
  await card.getByRole("button", { name: "收起问题" }).click();
  await card.getByRole("button", { name: "展开问题" }).click();
  await expect(card.getByRole("textbox", { name: "回答：下一步做什么？" })).toHaveValue("先查日志");
  await card.getByRole("button", { name: "下一题" }).click();
  await card.getByRole("textbox", { name: "回答：哪个任务失败了？" }).fill("昨晚的任务");
  const submitted = page.waitForRequest(
    (request) =>
      request.url().endsWith("/pending-requests/question-1/resolve") && request.method() === "POST",
  );
  await card.getByRole("button", { name: "发送回答" }).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    resolution: {
      action: "accept",
      content: {
        question_0: "None of the above",
        question_0_note: "先查日志",
        question_1: "昨晚的任务",
      },
    },
  });
  // 实际会话收到解析事件后移除卡片；这里拦截 HTTP，验证回传与提交锁。
  await expect(card.getByRole("button", { name: "发送回答" })).toBeDisabled();
});

test("closes queued ACP questions and removes expired questions @cross-browser", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  const sessionId = "e2e-session";
  await page.routeWebSocket("**/v1/projects/codexly/events?*", (socket) => {
    sockets.push(socket);
    socket.send(
      JSON.stringify({ type: "connection.ready", version: 3, sessionId, latestSequence: 0 }),
    );
  });
  const request = {
    acp: true,
    codexAsyncQuestion: true,
    createdAt: "2026-11-25T00:00:00.000Z",
    expiresAt: null,
    fields: [
      {
        id: "question_0",
        title: "继续吗？",
        type: "string",
        description: null,
        defaultValue: null,
        required: false,
        format: null,
        minLength: null,
        maxLength: null,
      },
    ],
    itemId: "acp:elicitation:question-1",
    message: "继续吗？",
    mode: "form",
    projectId: "codexly",
    requestId: "question-1",
    serverName: "Codex",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "mcp_elicitation",
  };
  const queued = { ...request, requestId: "question-2", itemId: "acp:elicitation:question-2" };
  let pendingRequests = [request, queued];
  await page.route(taskSnapshotRoute(request.taskId), (route) =>
    route.fulfill({
      json: {
        ...taskSnapshotResponse,
        checkpoint: { sessionId, sequence: 0 },
        snapshot: { ...taskSnapshot, pendingRequests, status: "running" },
      },
    }),
  );
  const cancelRoute = "**/v1/projects/codexly/tasks/task-1/pending-requests/question-2/resolve";
  await page.route(cancelRoute, (route) => route.abort());
  await page.goto("/p/codexly/t/task-1");
  const dock = page.locator('[data-slot="pending-request-dock"]');
  const cards = dock.getByRole("region", { name: "待回答问题" });
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole("textbox")).toBeEnabled();
  await expect(cards.nth(1).getByRole("textbox")).toBeDisabled();
  // 队列位于独立滚动容器内，等待首张卡片可交互并将第二张的关闭按钮完整滚入视口。
  const closeQueued = cards.nth(1).getByRole("button", { name: "关闭问题" });
  await closeQueued.scrollIntoViewIfNeeded();
  await expect(closeQueued).toBeInViewport({ ratio: 1 });
  const cancelled = page.waitForRequest(cancelRoute);
  await closeQueued.click();
  expect((await cancelled).postDataJSON()).toMatchObject({ resolution: { action: "cancel" } });
  await expect(cards).toHaveCount(1);
  pendingRequests = [queued, request];
  await page.goto("/p/codexly/t/task-2");
  await expect(page.getByRole("main", { name: "任务时间线" })).toBeVisible();
  await page.goto("/p/codexly/t/task-1");
  await expect(cards).toHaveCount(1);
  await page.reload();
  await expect(cards).toHaveCount(1);
  await expect(cards.getByRole("textbox")).toBeEnabled();
  await expect.poll(() => sockets.length).toBeGreaterThan(0);

  const event = {
    version: 2,
    provider: "acp",
    sessionId,
    taskId: request.taskId,
    turnId: request.turnId,
    timestamp: "2026-11-25T00:01:00.000Z",
  };
  const expired = {
    ...event,
    sequence: 2,
    itemId: request.itemId,
    type: "pending_request.expired",
    payload: { request: { ...request, status: "expired" } },
  };
  const resolved = {
    ...event,
    sequence: 1,
    itemId: queued.itemId,
    type: "pending_request.resolved",
    payload: { request: { ...queued, status: "resolved" } },
  };
  for (const socket of sockets)
    socket.send(JSON.stringify({ type: "events.batch", version: 3, events: [resolved, expired] }));
  await expect(dock).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();

  const warning = {
    version: event.version,
    provider: event.provider,
    sessionId,
    taskId: request.taskId,
    timestamp: event.timestamp,
    sequence: 3,
    type: "task.notice",
    payload: {
      code: "acp_notice",
      level: "info",
      severity: "warning",
      message: "Code Mode is unavailable because failed to spawn code-mode host",
    },
  };
  const publish = (events: readonly unknown[]) =>
    sockets.at(-1)?.send(JSON.stringify({ type: "events.batch", version: 3, events }));
  publish([warning]);
  const notice = page.getByText(warning.payload.message, { exact: true });
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "关闭会话通知" }).click();
  await expect(notice).toHaveCount(0);
  const socketCount = sockets.length;
  await page.reload();
  await expect.poll(() => sockets.length).toBeGreaterThan(socketCount);
  await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
  const other = "Another ACP warning";
  publish([
    resolved,
    expired,
    warning,
    { ...warning, sequence: 4, payload: { ...warning.payload, message: other } },
  ]);
  await expect(page.getByText(other, { exact: true })).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("shows CodeFree O choices in the shared question card @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pendingRequest = {
    acp: true,
    createdAt: "2026-11-30T00:00:00.000Z",
    expiresAt: null,
    fields: [
      {
        id: "question_0",
        type: "select",
        title: "是否继续关联工作项？",
        description: "工作项查询失败",
        defaultValue: null,
        required: true,
        options: [
          { label: "重试查询", value: "重试查询", description: "再次查询工作项" },
          { label: "跳过关联", value: "跳过关联", description: "直接提交" },
        ],
      },
    ],
    itemId: "acp:elicitation:codefree-question",
    message: "是否继续关联工作项？",
    mode: "form",
    projectId: "codexly",
    requestId: "codefree-question",
    serverName: "CodeFree O",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "mcp_elicitation",
  };
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        ...taskSnapshotResponse,
        snapshot: { ...taskSnapshot, pendingRequests: [pendingRequest], status: "running" },
      },
    }),
  );
  const resolveRoute =
    "**/v1/projects/codexly/tasks/task-1/pending-requests/codefree-question/resolve";
  await page.route(resolveRoute, (route) =>
    route.fulfill({ json: { request: { ...pendingRequest, status: "resolved" } } }),
  );
  await page.goto("/p/codexly/t/task-1");
  const card = page.getByRole("region", { name: "待回答问题" });
  await expect(card.getByText(pendingRequest.message, { exact: true })).toHaveCount(1);
  await card.getByRole("radio", { name: /跳过关联/u }).check();
  const submitted = page.waitForRequest(
    (request) =>
      request.url().endsWith("/pending-requests/codefree-question/resolve") &&
      request.method() === "POST",
  );
  await card.getByRole("button", { name: "发送回答" }).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    resolution: { action: "accept", content: { question_0: "跳过关联" } },
  });
});

test("loads ACP session history in the Timeline @smoke", async ({ page }) => {
  await page.unroute("**/v1/**");
  const matchesSnapshot = taskSnapshotRoute("task-realtime");
  // 首次读取由真实 ACP 进程恢复历史，先确认快照响应，再检查消息渲染。
  const [snapshot] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "GET" && matchesSnapshot(new URL(response.url())),
    ),
    page.goto("/p/codexly/t/task-realtime"),
  ]);
  expect(snapshot.ok()).toBe(true);

  await expect(page.getByText("ACP 历史输入", { exact: true })).toBeVisible();
  await expect(page.getByText("ACP 历史回复", { exact: true })).toBeVisible();
});

test("opens context without requesting the retired runtime endpoints", async ({ page }) => {
  const retiredRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/(mcp-servers|background-terminals|memory)(?:\/|$)/u.test(path)) {
      retiredRequests.push(path);
    }
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  const inspector = page.getByRole("complementary", { name: "运行环境" });
  await inspector.getByRole("tab", { name: "上下文", exact: true }).click();
  await expect(inspector.getByRole("tab", { name: "上下文" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(inspector.getByRole("region", { name: "MCP", exact: true })).toHaveCount(0);
  expect(retiredRequests).toEqual([]);
});
