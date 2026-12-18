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

test.each(["web", "desktop"])("%s 区分断流与普通内部错误", async (platform) => {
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
      turns: ["普通消息", failure].map((text, index) => ({
        id: String(index), status: "failed", startedAt: timestamp, completedAt: timestamp, error: "Internal error",
        items: [{ id: "reply-" + String(index), type: "message", role: "assistant", text: text + "\n\n" }],
      } as const)),
    },
  } as const;
  await using screen = await render(<TooltipProvider><div style={{ height: 700, width: "100%" }}>
    {platform === "web"
      ? <WebTimeline {...props} store={createWebStore(identity, response)} />
      : <DesktopTimeline {...props} store={createDesktopStore(identity, response)} />}
  </div></TooltipProvider>);
  expect(screen.getByText("Internal error", { exact: true }).elements()).toHaveLength(1);
  await expect.element(screen.getByText("模型连接中断，本轮已停止。")).toBeVisible();
});
