import "../../../shared/styles/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import { TaskEventTarget } from "@codexly/client/runtime/project-runtime-recovery";
import { changeAppLanguage } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { TimelineItemContent } from "@codexly/workbench/views/task-timeline-items";
import { WorkbenchClientContext } from "@codexly/workbench/views/project-context-state";
import { nativeClient } from "../../projects/project-query-contracts.js";
import { TaskStoreTimeline } from "@codexly/workbench/views/task-timeline-store";
import { createProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import type { CodexlyRuntimeClient } from "../../projects/project-queries.js";
import type { SubscribeAgentEventsOptions } from "../../../platform/native-client-types.js";
import type { AgentTaskSnapshotResponse } from "../../../protocol/index.js";

function splitTaskSnapshot(taskId: string): AgentTaskSnapshotResponse {
  return {
    checkpoint: { sequence: 0, sessionId: "session" },
    snapshot: {
      id: taskId, projectId: "project", title: taskId, pinned: false,
      updatedAt: "2026-10-27T00:00:00Z", status: "idle", pendingRequests: [],
      turnsNextCursor: null, contextUsage: null, goal: null, plan: null,
      settings: { approvalPolicy: "on-request", approvalsReviewer: "user", model: "model", reasoningEffort: "high", sandboxMode: "workspace-write" },
      turns: [],
    },
  };
}

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  convertFileSrc: (path: string, protocol: string) => `http://${protocol}.localhost/${path}`,
}));

it("展开命令后先展示调用参数，再展示输出和截断提示", async () => {
  await changeAppLanguage("zh-CN");
  await using screen = await render(
    <TooltipProvider>
      <TimelineItemContent
        isLastTurnItem
        item={{
          command: "pnpm check",
          cwd: "/workspace/Codexly",
          id: "command-expanded",
          output: "268 passed",
          outputOmitted: { bytes: 128, lines: 3 },
          status: "completed",
          type: "command",
        }}
        onOpenFileDiff={vi.fn()}
        onOpenSourceFile={vi.fn()}
        projectId="codexly"
        taskId="task-1"
        turnStatus="completed"
      />
    </TooltipProvider>,
  );
  expect(screen.container.textContent).not.toContain("268 passed");
  await screen.getByRole("button").click();
  await expect.element(screen.getByText("命令输出已省略 128 个 UTF-8 字节和 3 行")).toBeVisible();
  const content = screen.container.textContent ?? "";
  expect(content).toContain('"command": "pnpm check"');
  expect(content).toContain('"cwd": "/workspace/Codexly"');
  expect(content).toMatch(/参数.*268 passed/su);
});

it("大日志从当前任务授权的系统入口打开", async () => {
  await changeAppLanguage("zh-CN");
  using fetchPage = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const data = new Uint8Array(131075).fill(97);
    return new Response(data, {
      status: 206,
      headers: { "Content-Range": "bytes 0-131074/17825792" },
    });
  });
  using open = vi.spyOn(nativeClient, "openTaskAttachment").mockResolvedValue({ attachmentId: "history-log", status: "opened" });
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}><TooltipProvider>
      <WorkbenchClientContext value={nativeClient}>
      <TimelineItemContent
        isLastTurnItem
        item={{
          type: "tool", id: "acp:tool:c", name: "已保存日志", status: "completed",
          outputAttachments: [{
            kind: "file", id: "history-log", name: "完整命令输出-1.txt", mediaType: "text/plain", size: 17 * 1024 * 1024,
          }],
        }}
        onOpenFileDiff={vi.fn()}
        onOpenSourceFile={vi.fn()}
        projectId="project"
        taskId="task"
        turnStatus="completed"
      />
      </WorkbenchClientContext>
    </TooltipProvider></QueryClientProvider>,
  );
  await screen.getByRole("button", { name: /已保存日志/u }).click();
  const original = screen.getByRole("button", { name: "打开附件 完整命令输出-1.txt" });
  await expect.element(original).toBeVisible();
  await original.click();
  await expect.element(screen.getByRole("button", { name: "下一页" })).toBeVisible();
  expect(fetchPage.mock.calls.at(-1)?.[1]?.headers).toEqual({ Range: "bytes=0-131074" });
  await screen
    .getByRole("dialog")
    .getByRole("button", { name: "打开附件 完整命令输出-1.txt" })
    .click();
  expect(open).toHaveBeenCalledWith("project", "task", "history-log");
});

it("展开日志后以首尾预览替换旧窗口，并从新游标继续接收末尾错误", async () => {
  using read = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const cursor = new URL(input instanceof Request ? input.url : String(input)).searchParams.get("cursor");
    if (cursor === "0") return Response.json({ cursor: 3, text: "旧窗口", done: false });
    if (cursor === "3") return Response.json({ cursor: 500000, text: "开头…末尾", reset: true, done: false });
    if (cursor === "500000") return Response.json({ cursor: 500002, text: "错误", done: true });
    throw new Error("Unexpected cursor");
  });
  await using screen = await render(
    <TooltipProvider>
      <TimelineItemContent
        isLastTurnItem
        item={{ type: "tool", id: "acp:tool:c", name: "测试日志", liveOutputId: "log", status: "running" }}
        onOpenFileDiff={vi.fn()}
        onOpenSourceFile={vi.fn()}
        projectId="project"
        taskId="task"
        turnStatus="running"
      />
    </TooltipProvider>,
  );
  expect(read).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: /测试日志/u }).click();
  await expect.element(screen.getByText("开头…末尾错误", { exact: true })).toBeVisible();
});

it("flushes a batched preamble before showing a command in the live timeline", async () => {
  const full = "我会检查服务器上的升级、重启脚本，确认它们是否会覆盖刚修改的参数。";
  const store = createTaskStore({ projectId: "project", taskId: "task" }, {
    checkpoint: { sequence: 0, sessionId: "session" },
    snapshot: {
      id: "task", projectId: "project", title: "Task", pinned: false,
      updatedAt: "2026-10-27T00:00:01Z", status: "running", pendingRequests: [],
      turnsNextCursor: null, contextUsage: null, goal: null, plan: null,
      settings: { approvalPolicy: "on-request", approvalsReviewer: "user", model: "model", reasoningEffort: "high", sandboxMode: "workspace-write" },
      turns: [{ id: "turn", status: "running", startedAt: "2026-10-27T00:00:00Z", completedAt: null, error: null, items: [] }],
    },
  });
  const target = new TaskEventTarget(store, async () => undefined, () => undefined);
  await using screen = await render(<StrictMode><TooltipProvider><div style={{height: 600, width: 800}}><TaskStoreTimeline connected store={store} onOpenFileDiff={() => undefined} onOpenSourceFile={() => undefined} onReviewFileChanges={() => undefined} onResolvePendingRequest={async () => undefined} /></div></TooltipProvider></StrictMode>);
  const base = { version: 2 as const, provider: "codex", sessionId: "session", taskId: "task", turnId: "turn", timestamp: "2026-10-27T00:00:02Z" };
  try {
    // 先显示首字，再连续交付尾部、完成和命令事件，验证文字转为静态后仍能完整展示。
    target.apply({ ...base, sequence: 1, itemId: "reply", type: "message.delta", payload: { delta: "我" } });
    await expect.element(screen.getByText("我", { exact: true })).toBeVisible();
    target.apply({ ...base, sequence: 2, itemId: "reply", type: "message.delta", payload: { delta: full.slice(1) } });
    target.apply({ ...base, sequence: 3, itemId: "reply", type: "item.completed", payload: { item: { id: "reply", type: "message", role: "assistant", text: full } } });
    target.apply({ ...base, sequence: 4, itemId: "command", type: "item.started", payload: { item: { id: "command", type: "command", command: "ssh server", cwd: "/tmp", status: "running", outputOmitted: { bytes: 0, lines: 0 } } } });
    expect(store.getState().getItem("reply", "turn")).toMatchObject({ text: full });
    await expect.element(screen.getByText(full, { exact: true })).toBeVisible();
  } finally {
    target.dispose();
  }
});

it("分屏保持挂载时，新消息首字仍触发快照同步且迟到快照不能截断正文", async () => {
  const left = splitTaskSnapshot("left-task");
  const right = splitTaskSnapshot("right-task");
  const leftStore = createTaskStore({ projectId: "project", taskId: "left-task" }, left);
  const rightStore = createTaskStore({ projectId: "project", taskId: "right-task" }, right);
  let resolveSnapshot!: (response: AgentTaskSnapshotResponse) => void;
  const pending = new Promise<AgentTaskSnapshotResponse>((resolve) => { resolveSnapshot = resolve; });
  let emit: SubscribeAgentEventsOptions["onEvent"] = () => { throw new Error("尚未连接事件流"); };
  const client: CodexlyRuntimeClient = {
    readTask: vi.fn(() => pending),
    subscribeEvents: vi.fn((options: SubscribeAgentEventsOptions) => {
      emit = options.onEvent;
      options.onConnectionState?.("connected");
      return () => undefined;
    }),
  };
  let synchronization: Promise<AgentTaskSnapshotResponse> | undefined;
  const runtime = createProjectRuntimeManager(client, {
    onTaskMetadataChanged(projectId, taskId, reason) {
      // 对应 ProjectProvider 的真实首字元数据同步分支：它会读取并回写 Snapshot，无须导航。
      if (reason === "assistant_reply_started") synchronization = runtime.refreshTaskSnapshot(projectId, taskId);
    },
  });
  const viewTask = vi.spyOn(runtime, "viewTask");
  const detachLeft = runtime.attachTaskStore(left, leftStore, async () => undefined);
  const detachRight = runtime.attachTaskStore(right, rightStore, async () => undefined);
  runtime.viewTask("project", "left-task");
  const actions = { onOpenFileDiff: () => undefined, onOpenSourceFile: () => undefined, onReviewFileChanges: () => undefined, onResolvePendingRequest: async () => undefined };
  await using screen = await render(<StrictMode><TooltipProvider><div style={{ display: "flex", height: 600, width: 1200 }}>
    <section aria-label="左侧分屏" style={{ display: "flex", width: 600 }}><TaskStoreTimeline connected store={leftStore} {...actions} /></section>
    <section aria-label="右侧分屏" style={{ display: "flex", width: 600 }}><TaskStoreTimeline connected store={rightStore} {...actions} /></section>
  </div></TooltipProvider></StrictMode>);
  const panes = Array.from(screen.container.querySelectorAll("section[aria-label$='分屏']"));
  const base = { version: 2 as const, provider: "codex", sessionId: "session", taskId: "left-task", turnId: "new-turn", timestamp: "2026-10-27T00:00:02Z" };
  const full = "我会检查配置并执行命令。";
  try {
    // 已有分屏内发送新消息，不切换任务；首字就会启动后台快照读取。
    emit({ ...base, sequence: 1, type: "turn.started", payload: { turn: { id: "new-turn", status: "running", startedAt: base.timestamp, completedAt: null, error: null, items: [{ id: "user", type: "message", role: "user", text: "检查配置" }] } } });
    emit({ ...base, sequence: 2, itemId: "reply", type: "message.delta", payload: { delta: "我" } });
    await expect.element(screen.getByText("我", { exact: true })).toBeVisible();
    expect(client.readTask).toHaveBeenCalledExactlyOnceWith("project", "left-task", { summary: true });
    const current = leftStore.getState().reconstructSnapshot()!;
    const { runtime, settings, ...legacy } = current;
    if (runtime !== undefined || settings === undefined) throw new Error("应为旧运行时快照");
    const captured: AgentTaskSnapshotResponse = { checkpoint: { sessionId: "session", sequence: 2 }, snapshot: { ...legacy, settings, pendingRequests: [] } };
    emit({ ...base, sequence: 3, itemId: "reply", type: "message.delta", payload: { delta: full.slice(1) } });
    emit({ ...base, sequence: 4, itemId: "reply", type: "item.completed", payload: { item: { id: "reply", type: "message", role: "assistant", text: full } } });
    emit({ ...base, sequence: 5, itemId: "command", type: "item.started", payload: { item: { id: "command", type: "command", command: "pwd", cwd: "/tmp", status: "running", outputOmitted: { bytes: 0, lines: 0 } } } });
    // 迟到的首字快照仅覆盖至序号 2；原生一致性保护禁止将它误标成包含序号 3..5。
    resolveSnapshot(captured);
    await synchronization;
    await expect.element(screen.getByText(full, { exact: true })).toBeVisible();
    expect(leftStore.getState().getItem("reply", "new-turn")).toMatchObject({ text: full });
    expect(rightStore.getState().turnIds).toEqual([]);
    const finalPanes = screen.container.querySelectorAll("section[aria-label$='分屏']");
    expect(finalPanes[0]).toBe(panes[0]);
    expect(finalPanes[1]).toBe(panes[1]);
    expect(viewTask).toHaveBeenCalledExactlyOnceWith("project", "left-task");
    expect(client.subscribeEvents).toHaveBeenCalledOnce();
  } finally {
    detachLeft();
    detachRight();
    runtime.dispose();
  }
});
