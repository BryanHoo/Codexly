import { acpSubagentItemPrefix, type AgentItem } from "@codexly/protocol";
import { useState } from "react";
import { expect, onTestFinished, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { userEvent } from "vitest/browser";
import { createTaskStore } from "@codexly/client/runtime/task-store";
import type { ProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import type { SubagentSelection } from "@codexly/workbench/subagent";
import { SubagentSection } from "@codexly/workbench/views/workbench-inspector-sections";
import { useSubagentIndex } from "@codexly/ui/agent/subagent-group";
import { nativeClient, WorkbenchClientContext } from "../../projects/project-query-contracts.js";
import { SubagentOutputDialog } from "@codexly/workbench/views/subagent-output-dialog";
import "../../../shared/styles/globals.css";

const { runtimeMock } = vi.hoisted(() => ({ runtimeMock: vi.fn() }));
vi.mock("@codexly/client/runtime/use-task-runtime", () => ({ useTaskRuntime: runtimeMock }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  convertFileSrc: (path: string, protocol: string) => `http://${protocol}.localhost/${path}`,
}));

test.each([
  {
    engine: "acp-codefree-o",
    name: "task",
    title: "评估前端与 Rust 接口规模",
    input: {
      description: "评估前端与 Rust 接口规模",
      prompt: "统计桌面端接口。",
      subagent_type: "explore",
    },
  },
  {
    engine: "acp-antigravity-acp",
    name: "Running invoke_subagent",
    title: "Running invoke_subagent",
    input: {},
  },
  {
    engine: "acp-custom",
    name: "subagent",
    title: "查找缓存键定义",
    input: {
      agent: "explore",
      description: "查找缓存键定义",
      prompt: "检查构建缓存。",
    },
  },
] as const)("从右栏查看历史 $engine 委派与取消结果", async ({ engine, input, name, title }) => {
  const taskId = "parent";
  const store = createTaskStore(
    { projectId: "project", taskId },
    {
      checkpoint: { sequence: 0, sessionId: "session" },
      snapshot: {
        id: taskId,
        projectId: "project",
        engine,
        title: "研究会话",
        pinned: false,
        status: "idle",
        pendingRequests: [],
        updatedAt: "2026-12-05T04:26:23Z",
        contextUsage: null,
        goal: null,
        plan: null,
        turnsNextCursor: null,
        turns: [
          {
            id: "turn",
            status: "completed",
            startedAt: null,
            completedAt: null,
            error: null,
            items: [
              {
                id: "acp:tool:delegate",
                type: "tool",
                name,
                status: "failed",
                input,
                output: "Task cancelled",
              },
              {
                id: "acp:tool:read",
                type: "tool",
                name: "read",
                status: "completed",
                input: { filePath: "src/index.ts" },
              },
            ],
          },
        ],
      },
    },
  );
  runtimeMock.mockReturnValue({
    error: null,
    isPending: false,
    metadata: store.getState().snapshotMetadata,
    store,
    hasOlderHistory: false,
  });
  function Harness() {
    const [selection, setSelection] = useState<SubagentSelection | null>(null);
    const index = useSubagentIndex(store);
    return (
      <>
        <SubagentSection subagents={index?.roots ?? []} onOpenSubagent={setSelection} />
        <SubagentOutputDialog
          projectId="project"
          projectRuntime={{} as ProjectRuntimeManager}
          onClose={() => setSelection(null)}
          selection={selection}
        />
      </>
    );
  }
  await using screen = await render(<Harness />);
  const trigger = screen.getByRole("button", { name: new RegExp(title, "u") });
  await expect.element(trigger).toBeVisible();
  expect(screen.getByRole("button", { name: /read/u }).query()).toBeNull();
  await trigger.click();
  const dialog = screen.getByRole("dialog");
  const details = "prompt" in input ? input.prompt : title;
  await expect.element(dialog.getByText(details, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Task cancelled", { exact: true })).toBeVisible();
  expect(runtimeMock.mock.calls.at(-1)?.[1]).toBe(taskId);
});

test.each(["独立", "内嵌", "codex", "acp-fixture"] as const)(
  "%s 子代理复用右栏弹窗，增量输出跟随且上滚可暂停",
  async (kind) => {
    const acp = kind === "codex" || kind === "acp-fixture";
    const embedded = kind === "内嵌";
    const prefix = acpSubagentItemPrefix("child");
    const acpAnnouncement: AgentItem = {
      id: prefix,
      type: "acp_subagent",
      parentSessionId: "session",
      sessionId: "child",
      title: "研究员",
      state: "running",
    };
    const readTool: AgentItem = {
      id: prefix + "acp:tool:read",
      type: "tool",
      name: "Read src/cache.ts",
      status: "completed",
      input: "…",
      output: "…",
      outputAttachments: [
        {
          id: "history-read-input",
          name: "工具输入-1.txt",
          size: 18,
          kind: "text",
          mediaType: "text/plain",
        },
        {
          id: "history-read-output",
          name: "工具输出-1.txt",
          size: 81,
          kind: "text",
          mediaType: "text/plain",
        },
      ],
    };
    const report = (count: number) => ({
      id: acp ? prefix + "report" : "report",
      type: "message" as const,
      role: "assistant" as const,
      text: "正在读取文件。\n\n".repeat(count),
    });
    const makeSpawn = (count: number) => ({
      id: "spawn",
      type: "tool" as const,
      name: "agent/spawn",
      status: "running" as const,
      input: { prompt: "分析缓存", model: "test-model" },
      output: {
        parentTaskId: "parent",
        agents: [{ taskId: "child", nickname: "研究员", status: "running" }],
        turn: {
          id: "child-turn",
          status: "running",
          items: [
            { id: "initial", type: "message", role: "user", text: "分析缓存" },
            report(count),
          ],
        },
      },
    });
    const taskId = embedded || acp ? "parent" : "child";
    const store = createTaskStore(
      { projectId: "project", taskId },
      {
        checkpoint: { sequence: 0, sessionId: "session" },
        snapshot: {
          id: taskId,
          projectId: "project",
          ...(acp ? { engine: kind } : {}),
          title: "研究员",
          pinned: false,
          status: "running",
          pendingRequests: [],
          updatedAt: "2026-10-29T00:00:00Z",
          contextUsage: null,
          goal: null,
          plan: null,
          turnsNextCursor: null,
          settings: {
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            model: "test-model",
            reasoningEffort: "high",
            sandboxMode: "workspace-write",
          },
          turns: [
            {
              id: "turn",
              status: "running",
              startedAt: "2026-10-29T00:00:00Z",
              completedAt: null,
              error: null,
              items: embedded
                ? [makeSpawn(40)]
                : [
                    ...(acp ? [acpAnnouncement, readTool] : []),
                    {
                      id: acp ? prefix + "initial" : "initial",
                      type: "message",
                      role: "user",
                      text: "分析缓存",
                    },
                    report(40),
                  ],
            },
          ],
        },
      },
    );
    runtimeMock.mockReturnValue({
      error: null,
      isPending: false,
      metadata: store.getState().snapshotMetadata,
      store,
      hasOlderHistory: false,
    });
    function Harness() {
      const [selection, setSelection] = useState<SubagentSelection | null>(null);
      const index = useSubagentIndex(acp ? store : undefined);
      return (
        <>
          {acp ? (
            <SubagentSection subagents={index?.roots ?? []} onOpenSubagent={setSelection} />
          ) : (
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                setSelection({
                  taskId: "child",
                  status: "running",
                  ...(embedded ? { embedded: { parentTaskId: "parent", itemId: "spawn" } } : {}),
                });
              }}
            >
              打开右栏子代理
            </button>
          )}
          <SubagentOutputDialog
            projectId="project"
            projectRuntime={{} as ProjectRuntimeManager}
            onClose={() => setSelection(null)}
            selection={selection}
          />
        </>
      );
    }
    await using screen = await render(
      <WorkbenchClientContext value={nativeClient}>
        <Harness />
      </WorkbenchClientContext>,
    );
    const trigger = screen.getByRole("button", {
      name: acp ? /研究员/ : "打开右栏子代理",
    });
    await trigger.click();
    // 首次打开按需下载共享浮层，等待可见后再读取真实布局。
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    expect(runtimeMock.mock.calls.at(-1)?.[1]).toBe(taskId);
    const dialog = screen.getByRole("dialog").element();
    expect(dialog.classList.contains("agent-operation-detail-dialog")).toBe(true);
    await expect.element(screen.getByText("分析缓存", { exact: true })).toBeVisible();
    expect(dialog.querySelector('[data-slot="message-scroller-viewport"]')).toBeNull();
    const viewport = dialog.querySelector<HTMLElement>("[data-operation-detail-body]")!;
    const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await expect.poll(gap).toBeLessThanOrEqual(1);
    const itemStore = [...store.getState().itemStoresByKey.values()].find(
      (item) => item.peek().id === (embedded ? "spawn" : report(1).id),
    )!;
    const append = (count: number) => {
      itemStore.replace(embedded ? makeSpawn(count) : report(count));
      itemStore.publish();
    };
    const initialHeight = viewport.scrollHeight;
    if (kind === "独立") {
      // 模拟 WebKit 在内容尺寸改变后、ResizeObserver 通知前派发的滚动位置修正。
      viewport.style.maxHeight = `${viewport.clientHeight - 48}px`;
      viewport.scrollTop -= 16;
      viewport.dispatchEvent(new Event("scroll"));
    }
    append(60);
    await expect.poll(() => viewport.scrollHeight).toBeGreaterThan(initialHeight);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    if (kind !== "独立") {
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -300 }));
    }
    viewport.scrollTop -= 300;
    viewport.dispatchEvent(new Event("scroll"));
    const readingTop = viewport.scrollTop;
    const readingHeight = viewport.scrollHeight;
    append(80);
    await expect.poll(() => viewport.scrollHeight).toBeGreaterThan(readingHeight);
    expect(viewport.scrollTop).toBeCloseTo(readingTop, 0);
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));
    append(100);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    if (acp) await expectStoredToolDetails(screen);
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
  },
);

async function expectStoredToolDetails(screen: Awaited<ReturnType<typeof render>>) {
  const originalFetch = globalThis.fetch;
  const request = vi.fn(async (url: URL) => {
    expect(url.pathname).toMatch(/^\/v1\/projects\/project\/tasks\/parent\/attachments\//u);
    return url.pathname.endsWith("/history-read-input")
      ? new Response('{"offset":125}')
      : new Response("", { status: 404 });
  });
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) =>
      typeof input === "string" && input.startsWith("http://task-attachment.localhost/")
        ? request(new URL(input))
        : originalFetch(input, init),
    );
  onTestFinished(() => {
    fetchMock.mockRestore();
  });
  const read = screen.getByRole("button", { name: /Read src\/cache\.ts/u });
  expect(request).not.toHaveBeenCalled();
  await read.click();
  await expect.element(screen.getByText(/"offset": 125/u)).toBeVisible();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /工具输出-1.txt/u })).toBeVisible();
  await expect.element(screen.getByText("…", { exact: true })).not.toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(2);
}
