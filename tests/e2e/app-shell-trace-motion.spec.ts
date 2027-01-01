import type { AgentItem } from "@codexly/protocol";
import { taskSnapshotRoute, expect, taskSnapshot, test } from "./fixtures/app-shell.js";

test.use({
  viewport: { width: 1280, height: 800 },
});

for (const { reduced, width, theme } of [
  { reduced: false, width: 1280, theme: "light" },
  { reduced: false, width: 390, theme: "dark" },
  { reduced: true, width: 1280, theme: "dark" },
  { reduced: true, width: 390, theme: "light" },
] as const) {
  test(`Trace 逐步执行、状态图标与减弱动态效果 (${String(reduced)}, ${String(width)}px, ${theme}) @cross-browser`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript((theme) => {
      localStorage.setItem("codexly.theme-preference", JSON.stringify({ theme, version: 1 }));
    }, theme);
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    const timestamp = new Date().toISOString();
    const items: AgentItem[] = [
      {
        id: "trace-user",
        type: "message",
        role: "user",
        text: "检查工作区，再运行测试，告诉我结果。",
      },
      {
        id: "trace-reasoning",
        type: "reasoning",
        content: "不公开的原始内容",
        summary:
          "## **检查工作区**\n\n先检查工作区，再运行有针对性的测试。\n\n只读取必要文件，保持现有改动。",
      },
    ];
    let sequence = 0;
    let completedAt: string | null = null;
    await page.route(taskSnapshotRoute("task-1"), async (route) => {
      await route.fulfill({
        json: {
          checkpoint: { sequence, sessionId: "trace-session" },
          snapshot: {
            ...taskSnapshot,
            title: "检查工作区与测试",
            status: completedAt === null ? "running" : "idle",
            turns: [
              {
                id: "trace-turn",
                status: completedAt === null ? "running" : "completed",
                completedAt,
                error: null,
                startedAt: timestamp,
                items,
              },
            ],
          },
        },
      });
    });
    await page.addInitScript(() => {
      type TraceWindow = Window & {
        __traceEmit?: (event: unknown) => void;
        __traceEntries?: number;
      };
      const target = window as TraceWindow;
      target.__traceEntries = 0;
      // 保留原型方法并在下面用 call 显式绑定实际元素。
      // oxlint-disable-next-line typescript/unbound-method
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (frames, options) {
        if (typeof options === "object" && options.id === "agent-entry")
          target.__traceEntries = (target.__traceEntries ?? 0) + 1;
        return animate.call(this, frames, options);
      };
      class TraceSocket extends EventTarget {
        public readonly bufferedAmount = 0;
        public readyState = 0;
        public constructor() {
          super();
          target.__traceEmit = (event) =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ events: [event], type: "events.batch", version: 3 }),
              }),
            );
          queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event("open"));
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  latestSequence: 0,
                  sessionId: "trace-session",
                  type: "connection.ready",
                  version: 3,
                }),
              }),
            );
          });
        }
        public send(): void {
          return undefined;
        }
        public close(code = 1000, reason = ""): void {
          this.readyState = 3;
          this.dispatchEvent(new CloseEvent("close", { code, reason }));
        }
      }
      Object.defineProperty(window, "WebSocket", { configurable: true, value: TraceSocket });
    });
    await page.goto("/p/codexly/t/task-1");
    const thinking = page.locator("[data-reasoning-summary]");
    await expect(thinking.getByRole("button")).toHaveAttribute("aria-expanded", "true");
    await expect(thinking.locator('[data-slot="trace-title"] .agent-shimmer-mask')).toHaveCSS(
      "animation-name",
      reduced ? "none" : "agent-shimmer",
    );
    expect(
      await page.evaluate(() => (window as Window & { __traceEntries?: number }).__traceEntries),
    ).toBe(0);

    const emitItem = async (item: AgentItem, type: "item.started" | "item.completed") => {
      const index = items.findIndex((current) => current.id === item.id);
      if (index < 0) items.push(item);
      else items[index] = item;
      sequence += 1;
      await page.evaluate(
        (event) =>
          (window as Window & { __traceEmit?: (event: unknown) => void }).__traceEmit?.(event),
        {
          version: 2,
          provider: "codex",
          sessionId: "trace-session",
          taskId: "task-1",
          turnId: "trace-turn",
          itemId: item.id,
          timestamp: new Date().toISOString(),
          sequence,
          type,
          payload: { item },
        },
      );
    };
    const command: AgentItem = {
      id: "trace-command",
      type: "command",
      command: "git status --short",
      cwd: "/workspace/Codexly",
      status: "running",
      outputOmitted: { bytes: 0, lines: 0 },
    };
    await emitItem(command, "item.started");
    const commandButton = page.getByRole("button", { name: /git status --short/ });
    await expect(commandButton.locator('[data-slot="trace-status-icon"]')).toHaveAttribute(
      "data-status",
      "running",
    );
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as Window & { __traceEntries?: number }).__traceEntries,
          ),
      )
      .toBe(reduced ? 0 : 1);
    const summaryHeader = thinking.getByRole("button");
    await expect(summaryHeader).toHaveAttribute("aria-expanded", "false");
    await expect(summaryHeader.locator('[data-slot="trace-title"]')).toHaveText("检查工作区");
    const summary = page.getByRole("dialog", { name: "检查工作区" });
    const details = summary.getByRole("region", { name: "检查工作区" });
    await summaryHeader.click();
    await expect(details).toContainText("只读取必要文件，保持现有改动。");
    await expect(details.getByRole("heading", { name: "检查工作区" })).toHaveCount(0);
    await expect(summary).not.toContainText("不公开的原始内容");
    await page.keyboard.press("Escape");
    await expect(summary).toBeHidden();
    await emitItem(
      {
        ...command,
        status: "completed",
        output: [
          " M packages/ui/src/core/trace.tsx",
          " M packages/ui/src/agent/tool.tsx",
          ...Array.from({ length: 100 }, (_, index) => `运行日志 ${String(index)}`),
        ].join("\n"),
      },
      "item.completed",
    );
    await expect(commandButton.locator('[data-slot="trace-status-icon"]')).toHaveAttribute(
      "data-status",
      "completed",
    );
    await expect(commandButton.locator('[data-slot="trace-title"]')).toHaveText(
      "git status --short",
    );
    expect(await commandButton.innerText()).not.toContain("已完成");
    await commandButton.click();
    const detail = page.getByRole("dialog", { name: "git status --short" });
    await expect(detail).toBeVisible();
    const detailBody = detail.locator("[data-operation-detail-body]");
    await expect
      .poll(() => detailBody.evaluate((node) => node.scrollHeight - node.clientHeight))
      .toBeGreaterThan(0);
    expect(
      await detail.evaluate((node) => node.closest("[data-operation-viewport]") === null),
    ).toBe(true);
    expect(
      await detail
        .locator('[data-slot="terminal-content"]')
        .evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeLessThanOrEqual(1);
    await expect(page.locator('[data-slot="terminal-content"]')).toContainText(
      "packages/ui/src/core/trace.tsx",
    );
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(detail).toBeHidden();
    await expect(commandButton).toBeFocused();
    const checks: AgentItem = {
      ...command,
      id: "trace-tests",
      command: "pnpm test",
      status: "running",
    };
    await emitItem(checks, "item.started");
    await expect(page.getByRole("button", { name: /pnpm test/ })).toBeVisible();
    await emitItem({ ...checks, status: "completed", output: "42 tests passed" }, "item.completed");
    const operationViewport = page.locator("[data-operation-viewport]");
    // 超过五行后，批量工具事件只能改变内部滚动高度，不能推动整页。
    for (let index = 0; index < 5; index += 1) {
      await emitItem(
        {
          ...checks,
          id: `compact-${String(index)}`,
          command: `echo compact-${String(index)}`,
          status: "completed",
        },
        "item.completed",
      );
    }
    await expect(page.getByRole("button", { name: /echo compact-4/ })).toBeAttached();
    await expect
      .poll(() => operationViewport.evaluate((element) => element.clientHeight))
      .toBe(156);
    const conversationViewport = page.locator('[data-slot="message-scroller-viewport"]');
    const measureOuter = () =>
      conversationViewport.evaluate((element) => ({
        height: element.scrollHeight,
        top: element.scrollTop,
      }));
    // 等待已有入场/折叠动画结束，再采集外层布局基线。
    await page.locator("[data-operation-group]").evaluate(async (element) => {
      await Promise.all(
        element
          .getAnimations({ subtree: true })
          .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
          .map((animation) => animation.finished.catch(() => undefined)),
      );
    });
    const outerBefore = await measureOuter();
    await emitItem(
      { ...checks, id: "compact-latest", command: "echo compact-latest", status: "completed" },
      "item.completed",
    );
    await expect(page.getByRole("button", { name: /echo compact-latest/ })).toBeAttached();
    await expect.poll(measureOuter).toEqual(outerBefore);
    await operationViewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
      element.scrollTop = 0;
    });
    await emitItem(
      { ...checks, id: "compact-paused", command: "echo compact-paused", status: "completed" },
      "item.completed",
    );
    await expect(page.getByRole("button", { name: /echo compact-paused/ })).toBeAttached();
    await expect(operationViewport).toHaveJSProperty("scrollTop", 0);
    await expect(page.locator(".agent-operation-latest")).toHaveCount(0);
    await operationViewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect
      .poll(() =>
        operationViewport.evaluate(
          (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect.poll(measureOuter).toEqual(outerBefore);
    // 稳定组身份使手动收起在随后事件到达时仍然有效。
    const operationTrigger = page.locator("[data-operation-group] > button");
    await operationTrigger.click();
    await emitItem(
      { ...checks, id: "compact-hidden", command: "echo compact-hidden", status: "completed" },
      "item.completed",
    );
    await expect(operationTrigger).toHaveAttribute("aria-expanded", "false");
    await expect(operationViewport).toBeHidden();
    await emitItem(
      {
        id: "trace-answer",
        type: "message",
        role: "assistant",
        text: "检查完成，测试全部通过。\n\n工作区保留了现有改动，执行过程可以随时展开查看。",
      },
      "item.started",
    );
    await expect(page.getByText("检查完成，测试全部通过。", { exact: true })).toBeVisible();
    expect(
      await page
        .locator('[data-slot="message-scroller-viewport"]')
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    // 恢复请求必须拿到与最后事件相同的权威状态，不能用新 checkpoint 配旧的 running 回合。
    completedAt = new Date().toISOString();
    sequence += 1;
    await page.evaluate(
      (event) =>
        (window as Window & { __traceEmit?: (event: unknown) => void }).__traceEmit?.(event),
      {
        version: 2,
        provider: "codex",
        sessionId: "trace-session",
        taskId: "task-1",
        turnId: "trace-turn",
        timestamp: new Date().toISOString(),
        sequence,
        type: "turn.completed",
        payload: {
          turn: {
            id: "trace-turn",
            status: "completed",
            startedAt: timestamp,
            completedAt,
            error: null,
            items,
          },
        },
      },
    );
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  });
}
