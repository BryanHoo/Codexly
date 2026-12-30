import { expect, test } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { createTaskStore as createWebStore } from "../../../apps/web/src/features/conversation/runtime/task-store.js";
import { TaskStoreTimeline as WebTimeline } from "../../../apps/web/src/features/workbench/components/task-timeline-store.js";
import { createTaskStore as createDesktopStore } from "../../src/features/conversation/runtime/task-store.js";
import { TaskStoreTimeline as DesktopTimeline } from "../../src/features/workbench/components/task-timeline-store.js";
import { i18n as webI18n } from "../../../apps/web/src/i18n/i18n.js";
import { i18n } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

const timestamp = "2026-11-05T01:29:45.000Z";

const failure = "stream disconnected before completion: error sending request";
const identity = { projectId: "project", taskId: "task" };
const props = { connected: true, onOpenFileDiff: () => undefined,
  onOpenSourceFile: () => undefined, onReviewFileChanges: () => undefined,
  onResolvePendingRequest: () => Promise.resolve() };

test.each(["web", "desktop"])("%s 在失败提示中显示具体原因，保留正常回复且不重复显示断流消息", async (platform) => {
  await page.viewport(360, 900);
  await webI18n.changeLanguage("zh-CN");
  await i18n.changeLanguage("zh-CN");
  const response = {
    checkpoint: { sequence: 0, sessionId: "session" },
    snapshot: {
      id: "task", projectId: "project", title: "断流", pinned: false, engine: "codex",
      updatedAt: timestamp, status: "idle", pendingRequests: [],
      turnsNextCursor: null, contextUsage: null, goal: null, plan: null,
      settings: { approvalPolicy: "on-request", approvalsReviewer: "user", model: "model", reasoningEffort: "high", sandboxMode: "workspace-write" },
      turns: [
        { error: "Internal error", messages: ["普通消息"] },
        { error: "429 Too Many Requests", messages: [] },
        { error: "Agent 回合未能完整执行", messages: ["已完成检查", failure] },
      ].map(({ error, messages }, index) => ({
        id: String(index), status: "failed", startedAt: timestamp, completedAt: timestamp, error,
        items: messages.map((text, n) => ({ id: `reply-${index}-${n}`, type: "message", role: "assistant", text: text + "\n\n" } as const)),
      } as const)),
    },
  } as const;
  await using screen = await render(<TooltipProvider><div style={{ height: 700, width: "100%" }}>
    {platform === "web"
      ? <WebTimeline {...props} store={createWebStore(identity, response)} />
      : <DesktopTimeline {...props} store={createDesktopStore(identity, response)} />}
  </div></TooltipProvider>);
  await expect.element(screen.getByText("已完成检查")).toBeVisible();
  const alerts = screen.getByRole("alert").elements();
  expect(alerts.map((element) => element.textContent)).toEqual([
    expect.stringContaining("智能体内部出错"),
    expect.stringMatching(/请求过于频繁.*429 Too Many Requests/su),
    expect.stringMatching(/模型连接中断.*检查网络.*stream disconnected before completion: error sending request/su),
  ]);
  expect(screen.getByText(failure, { exact: true }).elements()).toHaveLength(1);
  expect(alerts.every((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
