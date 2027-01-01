import { expect, it } from "vitest";
import { render } from "./render-component.js";
import { createTaskItemStore, type TaskStore } from "@codexly/client/runtime/task-store";
import { TimelineOperationGroupDisclosure } from "@codexly/workbench/views/task-timeline-operation-groups";
import { resolveCompletedTurnProcessItemIds } from "@codexly/frontend-core/turn-process";
import type { AgentItem } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";

it(`流式正文到达后收起工具，完成后折叠无阶段 ACP 过程`, async () => {
  const items: AgentItem[] = [
    { id: "progress", type: "message", role: "assistant", text: "检查项目" },
    { id: "tool", type: "tool", name: "检查工具", status: "completed" },
    { id: "reply", type: "message", role: "assistant", text: "" },
  ];
  const stores = new Map(items.map(item => [item.id, createTaskItemStore(item)]));
  const store = { getState: () => ({ itemStoresByKey: stores }) } as unknown as TaskStore;
  await using screen = await render(<TimelineOperationGroupDisclosure store={store} itemKeys={["tool"]} collapseAfterItemKey="reply"><div>原始工具过程</div></TimelineOperationGroupDisclosure>);
  try {
    const trigger = screen.getByRole("button");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    // 只写入增量缓冲；不能依靠 item.completed 或另一组件先物化正文才触发折叠。
    const reply = stores.get("reply")!;
    reply.appendDelta({ version: 2, type: "message.delta", itemId: "reply", taskId: "task", turnId: "turn", provider: "codex", sessionId: "session", sequence: 1, timestamp: "2026-11-20T00:00:00Z", payload: { delta: "检查完成" } });
    reply.publish();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await expect.poll(() => screen.getByText("原始工具过程").query()).toBeNull();
    const completed = items.map(item => item.id === "reply" ? { ...item, text: "检查完成" } : item) as AgentItem[];
    expect(resolveCompletedTurnProcessItemIds(completed, "completed", false, false, true)).toEqual(["progress", "tool"]);
    expect(resolveCompletedTurnProcessItemIds(completed, "running")).toEqual([]);
  } finally {
    await screen.unmount();
  }
});
