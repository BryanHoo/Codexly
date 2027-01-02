import { browser, expect } from "@wdio/globals";

import {
  approvalRequest,
  approvalTaskResponse,
  gitTaskResponse,
  longScrollTaskResponse,
  streamTaskResponse,
  taskResponse,
} from "./fixtures.js";
import {
  emitAgentEvent,
  connectMockProvider,
  installWebviewMocks,
  releaseApplicationStartup,
  type WebviewMocks,
} from "./mock-runtime.js";

let mocks: WebviewMocks;

async function waitForText(text: string): Promise<void> {
  await browser.waitUntil(
    async () => browser.execute((expected) => document.body.innerText.includes(expected), text),
    { timeoutMsg: `页面未显示：${text}` },
  );
}

async function waitForRequest(route: string) {
  await browser.waitUntil(async () => browser.execute(
    (key) => Boolean(window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__?.calls[key]?.length), route,
  ), { timeoutMsg: "未调用后台路由 " + route });
  return browser.execute((key) => window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__?.calls[key]?.[0], route);
}

async function openTask(title: string, response: unknown): Promise<void> {
  await mocks.readTask.mockResolvedValue(response);
  const link = await $(`//a[.//span[normalize-space(.)="${title}"]]`);
  await link.waitForDisplayed();
  await link.click();
  await expect(link).toHaveAttribute("aria-current", "page");
}

describe("桌面原生 WebView 关键流程", () => {
  before(async () => {
    // 应用入口会等待此处安装 IPC mock，确保启动查询不触碰真实用户环境。
    mocks = await installWebviewMocks();
    await releaseApplicationStartup();
  });

  it("在 ACP 设置保存自定义 API 后返回工作台", async () => {
    await connectMockProvider("sk-webview-test");

    await expect($('[aria-label="切换项目 Codexly"]')).toBeDisplayed();
  });

  it("接收流式消息并将运行中输入加入队列", async () => {
    await openTask("验证流式消息", streamTaskResponse);
    await waitForText("开始流式输出");
    await emitAgentEvent({
      itemId: "assistant-stream",
      payload: { delta: "原生流式消息完成" },
      provider: "codex",
      sequence: 1,
      sessionId: "session-stream-task",
      taskId: "stream-task",
      timestamp: "2026-08-30T02:00:01.000Z",
      turnId: "turn-stream",
      type: "message.delta",
      version: 2,
    });
    await waitForText("原生流式消息完成");

    await mocks.listQueue.mockResolvedValue({
      data: [
        {
          attachments: [],
          clientUserMessageId: "queue-client-1",
          id: "queue-1",
          skills: [],
          status: "queued",
          text: "排队补充测试",
        },
      ],
    });
    const composer = await $("aria/任务输入");
    await composer.click();
    await composer.setValue("排队补充测试");
    await $("aria/排队消息").click();
    const queued = await waitForRequest("POST /v1/projects/codeagent/tasks/stream-task/queue");
    expect(queued).toMatchObject({ input: { text: "排队补充测试" } });
    await waitForText("排队补充测试");
  });

  it("切换到巨型任务后置底，滚到顶部再挂载首个回合", async () => {
    await openTask(
      "推送GitHub打包，发布 GitHub Draft Release，本机gh可用",
      longScrollTaskResponse,
    );
    await waitForText("最新回复标记");
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const container = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
          if (!container || container.querySelector('[data-conversation-row="turn"][data-index="0"]')) return false;
          return container.scrollHeight - container.scrollTop - container.clientHeight < 24;
        }),
      { timeoutMsg: "巨型任务未置底或仍挂载屏外首回合" },
    );
    await browser.execute(() => {
      const container = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!;
      container.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      container.scrollTop = 0;
    });
    await waitForText("滚动回归输入 1");
    await expect($('[data-conversation-row="turn"][data-index="0"]')).toBeDisplayed();
  });

  it("在项目和任务之间切换且保持正确选中项", async () => {
    const otherProject = await $('[aria-label="切换项目 示例项目"]');
    await otherProject.click();
    await openTask("切换另一项目", taskResponse("other-task"));
    await expect(otherProject).toHaveAttribute("aria-expanded", "true");
  });

  it("完成 ACP 工具审批并传递原始选项", async () => {
    await openTask("处理命令审批", approvalTaskResponse);
    await waitForText("运行原生 WebView 测试");
    const approval = await $(`[data-approval-id="${approvalRequest.requestId}"]`);
    const allow = await approval.$('.//button[normalize-space(.)="允许"]');
    await allow.waitForEnabled();
    await allow.click();
    const route = "POST /v1/projects/codeagent/tasks/approval-task/pending-requests/command-approval-1/resolve";
    const resolution = await waitForRequest(route);
    expect(resolution).toEqual(expect.objectContaining({
      type: "tool_approval",
      resolution: { decision: "allow", optionId: "allow-once" },
    }));
  });

  it("从检查器提交 Git 变更", async () => {
    await openTask("提交 Git 变更", gitTaskResponse);
    await waitForText("更新入口");
    const inspectorToggle = await $("#workbench-inspector-toggle");
    if ((await inspectorToggle.getAttribute("aria-label")) === "展开上下文面板") {
      await inspectorToggle.click();
    }
    await $("//button[@role=\"tab\" and .//span[normalize-space(.)=\"变更\"]]").click();
    await $("#commit-message").waitForDisplayed();
    await $("#commit-message").setValue("test(webview): 覆盖原生流程");
    await $("//button[normalize-space(.)=\"提交\"]").click();

    const commit = await waitForRequest("POST /v1/projects/codeagent/git/commits");
    expect(commit).toMatchObject({ message: "test(webview): 覆盖原生流程" });
  });

  it("后续重新打开巨型任务时仍保持最新位置置底", async () => {
    await openTask(
      "推送GitHub打包，发布 GitHub Draft Release，本机gh可用",
      longScrollTaskResponse,
    );
    await waitForText("最新回复标记");
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const container = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
          if (container === null) return false;
          return container.scrollHeight - container.scrollTop - container.clientHeight < 24;
        }),
      { timeoutMsg: "后续重新打开巨型任务后未保持最新信息置底" },
    );
    const distanceFromBottom = await browser.execute(() => {
      const container = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
      if (container === null) return Number.POSITIVE_INFINITY;
      return container.scrollHeight - container.scrollTop - container.clientHeight;
    });
    expect(distanceFromBottom).toBeLessThan(24);
  });

  it("从桌面设置启动本机 Web，关闭开关后停止监听", async () => {
    await $("#global-settings-trigger").click();
    await $('//button[normalize-space(.)="Web 访问"]').click();
    const toggle = await $('[role="switch"][aria-label="启动 Web 服务"]');
    await toggle.waitForClickable();
    await toggle.click();
    const address = await $("#settings-panel-access code");
    await address.waitForDisplayed();
    const url = await address.getText();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    try {
      expect(await (await fetch(url + "/v1/access")).json()).toMatchObject({
        mode: "local", authenticated: true,
      });
    } finally {
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(await fetch(url + "/v1/health").then(() => true, () => false)).toBe(false);
  });
});
