import { acpSubagentItemPrefix, type AgentItem } from "@codexly/protocol";
import { expect, taskSnapshot, taskSnapshotRoute, test } from "./fixtures/app-shell.js";

for (const { provider, engine, name, input, output, result } of [
  {
    provider: "CodeFree",
    engine: "acp-codefree-o",
    name: "查找构建缓存键",
    input: { description: "构建缓存研究", prompt: "查找缓存键定义。", subagent_type: "explore" },
    output:
      '<task id="ses_example" state="completed">\n<task_result>\n缓存键来自提交 SHA。\n</task_result>\n</task>',
    result: "缓存键来自提交 SHA。",
  },
  {
    provider: "Antigravity",
    engine: "acp-antigravity-acp",
    name: "Run invoke_subagent",
    input: { Role: "构建缓存研究", Prompt: "查找缓存键定义。", TypeName: "research" },
    output: undefined,
    result: "已派发，执行状态尚未确认",
  },
  {
    provider: "Antigravity 带工具输出",
    engine: "acp-antigravity-acp",
    name: "Run invoke_subagent",
    input: { Role: "构建缓存研究", Prompt: "查找缓存键定义。", TypeName: "research" },
    output: "缓存键来自提交 SHA。",
    result: "缓存键来自提交 SHA。",
  },
  {
    provider: "Custom ACP",
    engine: "acp-custom",
    name: "subagent",
    input: { agent: "explore", description: "构建缓存研究", prompt: "查找缓存键定义。" },
    output: { metadata: { sessionID: "ses_custom_child", status: "running" } },
    result: /ses_custom_child/u,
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
    if (provider === "CodeFree") {
      const card = page.locator("[data-subagent]").getByRole("button", { name: /构建缓存研究/u });
      await expect(card).toHaveCount(0);
      await page.getByRole("button", { name: "展开执行过程", exact: true }).click();
      await card.click();
      await expect(page.getByRole("dialog").getByText(result, { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(card).toBeFocused();
      await page.getByRole("button", { name: "收起执行过程", exact: true }).click();
      await expect(card).toHaveCount(0);
    }
    if (output === undefined) {
      const row = page.locator("[data-subagent] [data-status=dispatched]");
      await expect(row).toContainText("查找缓存键定义。");
    }
    const inspectorToggle = page.getByRole("button", { name: "展开上下文面板", exact: true });
    if (await inspectorToggle.isVisible()) await inspectorToggle.click();
    await page.getByRole("tab", { name: "上下文", exact: true }).click();
    const trigger = page.getByRole("button", {
      name: "查看子代理 构建缓存研究 的输出",
      exact: true,
    });
    if (output === undefined) await expect(trigger).toContainText("查找缓存键定义。");
    await trigger.click();
    const dialog = page.locator("[data-subagent-output-dialog]");
    await expect(dialog.getByText("查找缓存键定义。", { exact: true })).toBeVisible();
    if (provider === "Custom ACP") {
      await expect(dialog.getByText("已派发，执行状态尚未确认")).toBeVisible();
      await dialog.getByRole("button", { name: /查看原始回执/u }).click();
    }
    await expect(dialog.getByText(result, { exact: true })).toBeVisible();
    if (output === undefined) {
      await expect(dialog.getByText("已完成检查。")).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: /查看原始回执/u })).toHaveCount(0);
    }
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
      expect(childReads).toBe(0);
      await expect(page.locator("[data-subagent-details]")).toHaveCount(0);
      await trigger.click();
      const dialog = page.locator("[data-subagent-output-dialog]");
      await expect(dialog.getByText("检查构建缓存键", { exact: true })).toHaveCount(1);
      await expect(dialog.getByText("检查构建缓存键", { exact: true })).toBeVisible();
      await expect(dialog.getByText("test-model", { exact: true })).toBeVisible();
      await expect(dialog.getByText("high", { exact: true })).toBeVisible();
      await expect(dialog.getByText("缓存研究员", { exact: true })).toBeVisible();
      await expect(dialog.getByText("正在检查缓存", { exact: true })).toBeVisible();
      await expect(
        dialog.locator("[data-subagent-task] [data-slot=trace-status-icon]"),
      ).toHaveAttribute("data-status", "running");
      {
        const step = dialog.getByRole("button", { name: /read_file/ });
        await expect(step).toBeVisible();
        await expect(dialog.getByText("缓存键使用了提交标识。", { exact: true })).toBeVisible();
        await step.click();
        await expect(dialog.getByText("cacheKey = commitSHA", { exact: true })).toBeVisible();
      }
      expect(
        await dialog.evaluate((element) =>
          window.innerWidth < 760
            ? Math.abs(element.getBoundingClientRect().height - window.innerHeight) < 2
            : element.getBoundingClientRect().height <= window.innerHeight * 0.8 + 1,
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
        await sidebarDialog.evaluate((element) =>
          window.innerWidth < 760
            ? Math.abs(element.getBoundingClientRect().height - window.innerHeight) < 2
            : element.getBoundingClientRect().height <= window.innerHeight * 0.8 + 1,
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
  [1280, "acp-fixture"],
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
    const inline = page.locator("[data-subagent]").getByRole("button", { name: /缓存研究员/u });
    await expect(inline).toBeVisible();
    await inline.click();
    await expect(page.getByRole("dialog").getByText("后台追加报告", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(inline).toBeFocused();
    for (const text of ["嵌套研究员", "启动研究员", "第一份报告", "后台追加报告"]) {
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

test("并行委派按实际结果计数，手动收起仍能定位子代理审批 @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const items: AgentItem[] = [
    { id: "user", type: "message", role: "user", text: "请研究缓存失效原因" },
  ];
  for (const [id, title, state, stopReason] of [
    ["cache", "检查缓存键", "idle", "end_turn"],
    ["fallback", "验证回退逻辑", "idle", "error"],
    ["log", "核对构建日志", "running"],
    ["config", "读取构建配置", "running"],
    ["deps", "核对依赖", "running"],
    ["permissions", "检查权限", "requires_action"],
  ] as const) {
    const prefix = acpSubagentItemPrefix(id);
    items.push({
      id: prefix,
      type: "acp_subagent",
      sessionId: id,
      parentSessionId: "root",
      title,
      state,
      ...(stopReason ? { stopReason } : {}),
      ...(stopReason === "error" ? { errorMessage: "测试环境缺少依赖" } : {}),
    });
    if (id === "cache")
      items.push({
        id: prefix + "result",
        type: "message",
        role: "assistant",
        text: "缓存键包含提交 SHA，每次提交都会变化。",
      });
    if (id === "log")
      items.push({
        id: prefix + "read",
        type: "tool",
        name: "对比最近两次构建记录",
        status: "running",
      });
  }
  const request = {
    type: "command_approval",
    status: "pending",
    taskId: "task-1",
    projectId: "codexly",
    turnId: "turn-1",
    acpSubagent: { sessionId: "permissions", title: "检查权限" },
    createdAt: "2026-07-23T00:00:00.000Z",
    expiresAt: null,
    itemId: acpSubagentItemPrefix("permissions") + "cmd",
    requestId: "approval:child-1",
    availableDecisions: ["allow", "deny"],
    networkAccess: null,
    kind: "command",
    command: "pnpm check",
    cwd: "/workspace/Codexly",
    reason: "需要检查构建权限",
  };
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        snapshot: {
          ...taskSnapshot,
          status: "running",
          pendingRequests: [request],
          turns: [
            {
              id: "turn-1",
              status: "running",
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
  const group = page.locator("[data-subagent]");
  await expect(group).toHaveCount(1);
  const toggle = group.getByRole("button", { name: /6 个子代理/u });
  await expect(toggle).toContainText("待审批 1 · 失败 1 · 运行中 3 · 已完成 1");
  await expect(group.getByText("测试环境缺少依赖")).toBeVisible();
  await expect(group.getByText("对比最近两次构建记录")).toBeVisible();
  await expect(group.getByText("核对依赖")).toBeVisible();
  await expect(group.getByText("检查缓存键")).toHaveCount(0);
  await group.getByRole("button", { name: "还有 1 个" }).click();
  await expect(group.getByText(/缓存键包含提交 SHA/u)).toBeVisible();
  await toggle.click();
  await expect(group.getByText("核对构建日志")).toHaveCount(0);
  await expect(group.getByText("验证回退逻辑")).toBeVisible();
  await group.getByRole("button", { name: /检查权限/u }).click();
  await expect(page.getByRole("dialog")).toContainText("需要检查构建权限");
  await expect(page.getByRole("dialog")).not.toContainText("pnpm check");
  await page.getByRole("button", { name: "前往审批" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-request-id="approval:child-1"]')).toBeFocused();
});

test("同一委派的启动和等待原位合并，全部成功默认收起 @cross-browser", async ({ page }) => {
  const agents = [
    { taskId: "file", nickname: "检查文件", status: "completed" },
    { taskId: "build", nickname: "检查构建", status: "completed" },
  ];
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        snapshot: {
          ...taskSnapshot,
          turns: [
            {
              id: "turn-1",
              status: "completed",
              startedAt: null,
              completedAt: null,
              error: null,
              items: [
                { id: "user", type: "message", role: "user", text: "检查项目" },
                {
                  id: "spawn",
                  type: "tool",
                  name: "agent/spawn",
                  status: "completed",
                  output: { agents: agents.map((agent) => ({ ...agent, status: "running" })) },
                },
                {
                  id: "wait",
                  type: "tool",
                  name: "agent/wait",
                  status: "completed",
                  output: { agents },
                },
                { id: "answer", type: "message", role: "assistant", text: "已完成检查。" },
              ],
            },
          ],
        },
      },
    }),
  );
  await page.goto("/p/codexly/t/task-1");
  const group = page.locator("[data-subagent]");
  await expect(page.getByText("已完成检查。")).toBeVisible();
  await expect(group).toHaveCount(0);
  await page.getByRole("button", { name: "展开执行过程", exact: true }).click();
  const toggle = group.getByRole("button", { name: /2 个子代理/u });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("已完成 2");
  await toggle.click();
  await expect(group.getByText("检查文件")).toHaveCount(1);
  await expect(group.getByText("检查构建")).toHaveCount(1);
  await expect(page.getByText("已完成检查。")).toBeVisible();
});

test("下级提问在主对话可见，手机从上下文也能返回原始问题 @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const parent = "reviewer";
  const child = "tester";
  const request = {
    acp: true,
    acpSubagent: { sessionId: child, title: "测试员" },
    createdAt: "2026-11-25T00:00:00.000Z",
    expiresAt: null,
    fields: [
      {
        id: "question_0",
        type: "select",
        title: "测试哪个平台？",
        description: null,
        defaultValue: null,
        required: false,
        options: [
          { label: "桌面", value: "desktop" },
          { label: "移动", value: "mobile" },
        ],
      },
    ],
    itemId: "acp:elicitation:question-1",
    message: "请选择测试平台",
    mode: "form",
    projectId: "codexly",
    requestId: "question-1",
    serverName: "Codex",
    status: "pending",
    taskId: "task-1",
    turnId: "turn-1",
    type: "mcp_elicitation",
  };
  const items: AgentItem[] = [
    { id: "user", type: "message", role: "user", text: "请审查交互体验" },
    {
      id: acpSubagentItemPrefix(parent),
      type: "acp_subagent",
      sessionId: parent,
      parentSessionId: "root",
      title: "审阅者",
      state: "running",
    },
    {
      id: acpSubagentItemPrefix(child),
      type: "acp_subagent",
      sessionId: child,
      parentSessionId: parent,
      title: "测试员",
      state: "requires_action",
    },
  ];
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        snapshot: {
          ...taskSnapshot,
          status: "running",
          pendingRequests: [request],
          turns: [
            {
              id: "turn-1",
              status: "running",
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
  const group = page.locator("[data-subagent]");
  await expect(group.getByText("下级任务需关注")).toBeVisible();
  await expect(group.getByRole("button", { name: /测试员/u })).toContainText("待回答");
  await page.getByRole("button", { name: "展开上下文面板", exact: true }).click();
  await page.getByRole("tab", { name: "上下文", exact: true }).click();
  const branch = page.getByRole("button", { name: "审阅者 · 下级任务" });
  const trigger = page.getByRole("button", { name: "查看子代理 测试员 的输出" });
  await branch.click();
  await expect(trigger).toHaveCount(0);
  await branch.click();
  await trigger.click();
  await expect(page.getByRole("dialog")).toHaveAccessibleName("审阅者 / 子代理输出");
  await expect(page.getByRole("dialog")).toContainText("请选择测试平台");
  await page.getByRole("button", { name: "前往回答" }).click();
  const card = page.locator('[data-request-id="question-1"]');
  await expect(card).toBeFocused();
  await expect(card).toContainText("测试员");
  await expect(page.getByRole("button", { name: "展开上下文面板", exact: true })).toBeVisible();
});
