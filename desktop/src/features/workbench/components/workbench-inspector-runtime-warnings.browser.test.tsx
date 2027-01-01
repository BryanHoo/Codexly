import { expect, test } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { WorkbenchInspector } from "@codexly/workbench/views/workbench-inspector";

test("context lists runtime warnings and expands their details", async () => {
  await i18n.changeLanguage("zh-CN");
  const store = createTaskStore({ projectId: "project", taskId: "task" }, {
    checkpoint: { sequence: 0, sessionId: "session" },
    snapshot: {
      id: "task", projectId: "project", title: "Task", pinned: false,
      updatedAt: "2026-09-23T00:00:00Z", status: "running", pendingRequests: [],
      turns: [], turnsNextCursor: null, contextUsage: null, goal: null, plan: null,
      settings: { approvalPolicy: "on-request", approvalsReviewer: "user", model: "model",
        reasoningEffort: "high", sandboxMode: "workspace-write" },
    },
  });
  store.getState().applyEvents([
    {
      version: 2, provider: "codex", taskId: "task", sessionId: "session",
      sequence: 1, timestamp: "2026-09-23T00:00:01Z", type: "task.notice",
      payload: { code: "runtime_warning", level: "warning", message: "Hidden runtime warning" },
    },
    {
      version: 2, provider: "codex", taskId: "task", sessionId: "session",
      sequence: 2, timestamp: "2026-09-23T00:00:02Z", type: "task.notice",
      payload: { code: "strict_review_required", level: "warning", message: "Review required" },
    },
  ]);

  await using screen = await render(<TooltipProvider><div style={{ height: 640, width: 360 }}>
    <WorkbenchInspector
      contextOnly projectName="Project" projectPath="/project" projectRootId="root"
      taskId="task" taskStore={store}
    />
  </div></TooltipProvider>);
  const title = i18n.t("timeline.notice.runtime_warning", { ns: "conversation" });
  const summary = screen.getByText(`${title}: Hidden runtime warning`);
  await expect.element(summary).toBeInTheDocument();
  const detail = summary.element().closest("details");
  expect(detail?.open).toBe(false);
  const header = detail?.querySelector("summary");
  expect(header?.getBoundingClientRect().height).toBeGreaterThan(0);
  header?.click();
  expect(detail?.open).toBe(true);
  expect(screen.getByText("Hidden runtime warning", { exact: true }).element()).toBeVisible();
});
