import { acpSubagentItemPrefix, type AgentItem } from "@codexly/protocol";
import { expect, taskSnapshot, taskSnapshotRoute, test } from "./fixtures/app-shell.js";

for (const { provider, engine, name, input, output, result } of [
  {
    provider: "CodeFree",
    engine: "acp-codefree-o",
    name: "查找构建缓存键",
    input: { description: "构建缓存研究", prompt: "查找缓存键定义。", subagent_type: "explore" },
    output: "缓存键来自提交 SHA。",
    result: "缓存键来自提交 SHA。",
  },
  {
    provider: "Antigravity",
    engine: "acp-antigravity-acp",
    name: "Run invoke_subagent",
    input: { Role: "构建缓存研究", Prompt: "查找缓存键定义。", TypeName: "research" },
    output: "缓存键来自提交 SHA。",
    result: "缓存键来自提交 SHA。",
  },
  {
    provider: "OpenCode",
    engine: "acp-opencode",
    name: "subagent",
    input: { agent: "explore", description: "构建缓存研究", prompt: "查找缓存键定义。" },
    output: { metadata: { sessionID: "ses_opencode_child", status: "running" } },
    result: /ses_opencode_child/u,
  },
] as const) {
  test(`${provider} 委派结果可以从右栏打开 @cross-browser`, async ({ page }) => {
    const { settings: _settings, ...acpTaskSnapshot } = taskSnapshot;
    const items: AgentItem[] = [
      { id: "user", type: "message", role: "user", text: "检查构建缓存" },
      {
        id: "acp:tool:delegate",
        type: "tool",
        name,
        status: "completed",
        input,
        output,
      },
      { id: "answer", type: "message", role: "assistant", text: "已完成检查。" },
    ];
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        json: {
          checkpoint: { sequence: 0, sessionId: "delegation-session" },
          snapshot: {
            ...acpTaskSnapshot,
            runtime: "acp",
            engine,
            turns: [
              {
                id: "turn",
                status: "completed",
                startedAt: null,
                completedAt: null,
                error: null,
                items,
              },
            ],
          },
        },
      }),
    );

    await page.goto("/p/codexly/t/task-1");
    await expect(page.getByText("已完成检查。", { exact: true })).toBeVisible();
    const inspectorToggle = page.getByRole("button", { name: "展开上下文面板", exact: true });
    if (await inspectorToggle.isVisible()) await inspectorToggle.click();
    await page.getByRole("tab", { name: "上下文", exact: true }).click();
    const trigger = page.getByRole("button", {
      name: "查看子代理 构建缓存研究 的输出",
      exact: true,
    });
    await trigger.click();
    const dialog = page.locator("[data-subagent-output-dialog]");
    await expect(dialog.getByText("查找缓存键定义。", { exact: true })).toBeVisible();
    await expect(dialog.getByText(result, { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });
}

for (const width of [390, 1280]) {
  for (const embedded of [false, true]) {
    test(`子代理展示任务、状态与${embedded ? "嵌套执行记录" : "独立线程结果"} ${String(width)}px @cross-browser`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.route(taskSnapshotRoute("task-1"), async (route) => {
        await route.fulfill({
          json: {
            checkpoint: { sequence: 0, sessionId: "subagent-session" },
            snapshot: {
              ...taskSnapshot,
              status: "running",
              turns: [
                {
                  id: "parent-turn",
                  status: "running",
                  startedAt: new Date().toISOString(),
                  completedAt: null,
                  error: null,
                  items: [
                    { id: "user", type: "message", role: "user", text: "请研究缓存失效原因" },
                    {
                      id: "spawn",
                      type: "tool",
                      name: "agent/spawn",
                      status: "running",
                      input: {
                        prompt: "检查构建缓存键",
                        model: "test-model",
                        reasoningEffort: "high",
                      },
                      output: {
                        agents: [
                          {
                            taskId: "child-1",
                            nickname: "缓存研究员",
                            status: "running",
                            message: "正在检查缓存",
                          },
                        ],
                        ...(embedded
                          ? {
                              parentTaskId: "task-1",
                              turn: {
                                id: "child-turn",
                                status: "running",
                                startedAt: new Date().toISOString(),
                                completedAt: null,
                                error: null,
                                items: [
                                  {
                                    id: "child-turn:rendering-omitted",
                                    type: "activity",
                                    label: "已省略较早执行记录",
                                    status: "completed",
                                  },
                                  {
                                    id: "child-turn",
                                    type: "message",
                                    role: "user",
                                    text: "检查构建缓存键",
                                  },
                                  {
                                    id: "read",
                                    type: "tool",
                                    name: "read_file",
                                    status: "completed",
                                    input: { path: "scripts/cache.ts" },
                                    output: "cacheKey = commitSHA",
                                  },
                                  {
                                    id: "report",
                                    type: "message",
                                    role: "assistant",
                                    text: "缓存键使用了提交标识。",
                                  },
                                ],
                              },
                            }
                          : {}),
                      },
                    },
                  ],
                },
              ],
            },
          },
        });
      });
      let childReads = 0;
      await page.route(taskSnapshotRoute("child-1"), async (route) => {
        childReads += 1;
        await route.fulfill({
          json: {
            checkpoint: { sequence: 0, sessionId: "e2e-session" },
            snapshot: {
              ...taskSnapshot,
              id: "child-1",
              title: "缓存研究员",
              status: "running",
              turns: [
                {
                  id: "child-turn",
                  status: "running",
                  startedAt: new Date().toISOString(),
                  completedAt: null,
                  error: null,
                  items: [
                    { id: "child-user", type: "message", role: "user", text: "检查构建缓存键" },
                    {
                      id: "child-read",
                      type: "tool",
                      name: "read_file",
                      status: "completed",
                      input: { path: "scripts/cache.ts" },
                      output: "cacheKey = commitSHA",
                    },
                    {
                      id: "child-report",
                      type: "message",
                      role: "assistant",
                      text: "缓存键使用了提交标识。",
                    },
                  ],
                },
              ],
            },
          },
        });
      });
      await page.goto("/p/codexly/t/task-1");
      const trigger = page.locator("[data-subagent]").getByRole("button");
      await expect(trigger).toBeVisible();
      await expect(page.locator("[data-subagent-details]")).toHaveCount(0);
      await trigger.click();
      const dialog = page.getByRole("dialog", { name: /启动子代理/u });
      await expect(dialog.getByText("检查构建缓存键", { exact: true })).toHaveCount(1);
      await expect(dialog.getByText("检查构建缓存键", { exact: true })).toBeVisible();
      await expect(dialog.getByText("test-model", { exact: true })).toBeVisible();
      await expect(dialog.getByText("high", { exact: true })).toBeVisible();
      await expect(dialog.getByText("缓存研究员", { exact: true })).toBeVisible();
      await expect(dialog.getByText("正在检查缓存", { exact: true })).toBeVisible();
      await expect(
        dialog.locator("[data-subagent-task] [data-slot=trace-status-icon]"),
      ).toHaveAttribute("data-status", "running");
      if (embedded) {
        const step = dialog.getByRole("button", { name: /read_file/ });
        await expect(step).toBeVisible();
        await expect(dialog.getByText("缓存键使用了提交标识。", { exact: true })).toBeVisible();
        await step.click();
        await expect(dialog.getByText("cacheKey = commitSHA", { exact: true })).toBeVisible();
      }
      expect(
        await dialog.evaluate(
          (element) => element.getBoundingClientRect().height <= window.innerHeight * 0.8 + 1,
        ),
      ).toBe(true);
      expect(
        await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(page.locator("[data-subagent-details]")).toHaveCount(0);
      await expect(trigger).toBeFocused();
      const inspectorToggle = page.getByRole("button", { name: "展开上下文面板", exact: true });
      if (await inspectorToggle.isVisible()) await inspectorToggle.click();
      await page.getByRole("tab", { name: "上下文", exact: true }).click();
      const sidebarTrigger = page.getByRole("button", {
        name: "查看子代理 缓存研究员 的输出",
        exact: true,
      });
      await sidebarTrigger.click();
      const sidebarDialog = page.locator("[data-subagent-output-dialog]");
      await expect(sidebarDialog).toHaveClass(/agent-operation-detail-dialog/u);
      await expect(sidebarDialog.locator("[data-subagent-details]")).toBeVisible();
      await expect(sidebarDialog.getByText("检查构建缓存键", { exact: true })).toHaveCount(1);
      await expect(sidebarDialog.getByRole("button", { name: /read_file/ })).toBeVisible();
      await expect(sidebarDialog.locator('[data-slot="message-scroller-viewport"]')).toHaveCount(0);
      expect(
        await sidebarDialog.evaluate(
          (element) => element.getBoundingClientRect().height <= window.innerHeight * 0.8 + 1,
        ),
      ).toBe(true);
      if (embedded) expect(childReads).toBe(0);
      else expect(childReads).toBeGreaterThan(0);
      await page.keyboard.press("Escape");
      await expect(sidebarDialog).toHaveCount(0);
      await expect(sidebarTrigger).toBeFocused();
    });
  }
}

for (const [width, engine] of [
  [390, "codex"],
  [1280, "claude"],
] as const) {
  test(`${engine} ACP 子会话在右栏打开且隐藏内部启动回执 ${String(width)}px @cross-browser`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const prefix = acpSubagentItemPrefix("child:one");
    const otherPrefix = acpSubagentItemPrefix("child:two");
    const announcement: AgentItem = {
      id: prefix,
      type: "acp_subagent",
      parentSessionId: "parent",
      sessionId: "child:one",
      title: "缓存研究员",
      state: "running",
    };
    const input = '{"file_path":"src/cache.ts","offset":125}';
    const output = JSON.stringify([
      { type: "content", content: { type: "text", text: "const cacheKey = commitSHA;" } },
    ]);
    const files = [
      { id: "history-tool-input", name: "工具输入-1.txt", body: input },
      { id: "history-tool-output", name: "工具输出-1.txt", body: output },
    ];
    const reads: string[] = [];
    for (const file of files) {
      await page.route(`**/tasks/task-1/attachments/${file.id}*`, (route) => {
        reads.push(file.id);
        return route.fulfill({ body: file.body, contentType: "text/plain" });
      });
    }
    const receipt = "Async agent launched successfully. (This tool result is internal metadata)";
    const items: AgentItem[] = [
      { id: "user", type: "message", role: "user", text: "请检查构建" },
      {
        id: "acp:tool:spawn",
        type: "tool",
        name: "启动研究员",
        status: "completed",
        output: [{ type: "content", content: { type: "text", text: receipt } }],
      },
      announcement,
      {
        id: prefix + "acp:tool:read",
        type: "tool",
        name: "Read src/cache.ts",
        status: "completed",
        input: "…",
        output: "…",
        outputAttachments: files.map(({ id, name, body }) => ({
          id,
          name,
          kind: "text",
          mediaType: "text/plain",
          size: body.length,
        })),
      },
      { id: prefix + "report", type: "message", role: "assistant", text: "第一份报告" },
      {
        ...announcement,
        id: otherPrefix,
        parentSessionId: announcement.sessionId,
        sessionId: "child:two",
        title: "嵌套研究员",
      },
      { id: otherPrefix + "report", type: "message", role: "assistant", text: "嵌套报告" },
      { id: "answer", type: "message", role: "assistant", text: "父会话答复" },
    ];
    const turn = {
      id: "parent-turn",
      status: "completed",
      startedAt: null,
      completedAt: null,
      error: null,
      items,
    };
    const { settings: _settings, ...acpTaskSnapshot } = taskSnapshot;
    await page.route(taskSnapshotRoute("task-1"), async (route) => {
      await route.fulfill({
        json: {
          checkpoint: { sequence: 0, sessionId: "e2e-session" },
          snapshot: {
            ...acpTaskSnapshot,
            runtime: "acp",
            engine,
            turns: [
              turn,
              {
                ...turn,
                id: "background-turn",
                acpBackground: true,
                items: [
                  {
                    id: prefix + "background-report",
                    type: "message",
                    role: "assistant",
                    text: "后台追加报告",
                  },
                ],
              },
            ],
          },
        },
      });
    });
    await page.goto("/p/codexly/t/task-1");
    await expect(page.getByText("父会话答复", { exact: true })).toBeVisible();
    for (const text of ["缓存研究员", "嵌套研究员", "启动研究员", "第一份报告", "后台追加报告"]) {
      await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    }
    const inspectorToggle = page.getByRole("button", { name: "展开上下文面板", exact: true });
    if (await inspectorToggle.isVisible()) await inspectorToggle.click();
    await page.getByRole("tab", { name: "上下文", exact: true }).click();
    const trigger = page.getByRole("button", { name: "查看子代理 缓存研究员 的输出", exact: true });
    await trigger.click();
    const dialog = page.locator("[data-subagent-output-dialog]");
    await expect(dialog.getByText("第一份报告", { exact: true })).toBeVisible();
    await expect(dialog.getByText("后台追加报告", { exact: true })).toBeVisible();
    await expect(dialog.getByText("嵌套报告", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText("父会话答复", { exact: true })).toHaveCount(0);
    expect(reads).toEqual([]);
    await dialog.getByRole("button", { name: /Read src\/cache\.ts/u }).click();
    await expect(dialog.getByText(/"offset": 125/u)).toBeVisible();
    await expect(dialog.getByText("const cacheKey = commitSHA;", { exact: true })).toBeVisible();
    await expect(dialog.getByText("…", { exact: true })).toHaveCount(0);
    expect(reads.sort()).toEqual(["history-tool-input", "history-tool-output"]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.getByRole("button", { name: "查看子代理 嵌套研究员 的输出", exact: true }).click();
    await expect(dialog.getByText("嵌套报告", { exact: true })).toBeVisible();
    await expect(dialog.getByText("第一份报告", { exact: true })).toHaveCount(0);
  });
}
