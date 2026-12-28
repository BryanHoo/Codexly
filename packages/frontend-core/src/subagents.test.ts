import { acpSubagentItemPrefix, type AgentItem, type AgentItemStatus } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { getAcpSubagentStatus } from "./acp-subagent-presentation.js";
import { mergeSubagentTurns, subagentIndex, type SubagentState } from "./subagents.js";

function task(turns: Record<string, AgentItem[]>): SubagentState {
  const stores = new Map<string, { peek: () => AgentItem }>();
  const keys: Record<string, string[]> = {};
  for (const [turn, items] of Object.entries(turns)) {
    keys[turn] = items.map((item) => {
      const key = JSON.stringify([turn, item.id]);
      stores.set(key, { peek: vi.fn(() => item) });
      return key;
    });
  }
  return {
    taskId: "parent",
    turnIds: Object.keys(turns),
    itemKeysByTurnId: keys,
    itemStoresByKey: stores,
    pendingRequestsById: {},
  };
}
const native = (
  id: string,
  state: string,
  parent = "root",
): Extract<AgentItem, { type: "acp_subagent" }> => ({
  type: "acp_subagent",
  id: acpSubagentItemPrefix(id),
  sessionId: id,
  parentSessionId: parent,
  title: id,
  state,
});
function tool(
  name: string,
  status: AgentItemStatus,
  message?: string,
): Extract<AgentItem, { type: "tool" }> {
  return {
    type: "tool",
    name,
    id: name,
    status: "completed",
    output: { agents: [{ taskId: "child", status, message }] },
  };
}
const delegate = {
  id: "acp:tool:delegate",
  type: "tool",
  name: "subagent",
  input: { agent: "explore", prompt: "read" },
  status: "completed",
} as const;

it("空闲、断开、失败和取消不能算作完成", () => {
  expect(
    ["completed", "end_turn", "cancelled", "failed", "error", "max_tokens", undefined].map(
      (reason) => getAcpSubagentStatus("idle", reason),
    ),
  ).toEqual(["completed", "completed", "cancelled", "failed", "failed", "interrupted", "idle"]);
  expect(getAcpSubagentStatus("unknown")).toBe("unknown");
  expect(getAcpSubagentStatus("running", "error")).toBe("running");
});

it("只用同一子会话的公开结果回填原委派，子工具失败不等于任务失败", () => {
  const prefix = acpSubagentItemPrefix("a:b");
  const index = subagentIndex(
    task({
      start: [native("a:b", "running"), native("a", "running")],
      background: [
        { id: prefix + "read", type: "tool", name: "cat", status: "failed" },
        { id: prefix + "message", type: "message", role: "assistant", text: "a:b 结果" },
        { id: prefix + "prompt", type: "message", role: "user", text: "跟进" },
        { ...native("a:b", "idle"), stopReason: "end_turn" },
        {
          id: acpSubagentItemPrefix("a") + "message",
          type: "message",
          role: "assistant",
          text: "a 结果",
        },
      ],
    }),
  );
  expect(index.turns.get("start")?.entries).toMatchObject([
    { status: "completed", message: "a:b 结果" },
    { status: "running" },
  ]);
  expect(index.turns.get("background")?.anchor).toBeUndefined();
  expect(index.roots[1]?.message).toBeUndefined();
});

it("嵌套提问只关联同一会话，已处理时移除入口并保留原始等待状态", () => {
  const state = task({
    a: [
      native("main", "running"),
      native("mid", "running", "main"),
      native("leaf", "requires_action", "mid"),
    ],
  });
  const request = {
    type: "mcp_elicitation",
    status: "pending",
    requestId: "q",
    acpSubagent: { sessionId: "leaf" },
  };
  const index = subagentIndex({ ...state, pendingRequestsById: { q: request } });
  expect(index.turns.get("a")?.entries).toHaveLength(1);
  expect(index.roots).toMatchObject([
    {
      attention: true,
      children: [
        { attention: true, children: [{ status: "answer", requestId: "q", path: "main / mid" }] },
      ],
    },
  ]);
  const resolved = subagentIndex({
    ...state,
    pendingRequestsById: { q: { ...request, status: "resolved" } },
  });
  const leaf = resolved.roots[0]?.children?.[0]?.children?.[0];
  expect(leaf?.status).toBe("waiting");
  expect(leaf?.requestId).toBeUndefined();
});

it("同一线程跨回合的等待与列表只更新原委派，追加任务独立保留，关闭不留下转圈", () => {
  const index = subagentIndex(
    task({
      a: [tool("agent/spawn", "running")],
      b: [tool("agent/wait", "completed", "已修复"), tool("agent/list", "completed")],
      c: [tool("agent/followup_task", "running")],
      d: [tool("agent/close", "interrupted")],
    }),
  );
  expect(index.roots).toHaveLength(0);
  expect(index.turns.get("b")?.entries).toHaveLength(0);
  const merged = mergeSubagentTurns([...index.turns.values()]);
  expect(merged?.entries).toMatchObject([
    { message: "已修复", status: "completed" },
    { status: "interrupted" },
  ]);
  expect(merged?.anchor).toBe(index.turns.get("a")?.anchor);
  expect(merged?.hidden.has(index.turns.get("c")?.anchor ?? "")).toBe(true);
});

it("Codex 重连后复用已结束的子会话 ID，追加任务独立展示，后台回复和审批只跟随当前委派", () => {
  const child = { ...native("leaf", "idle"), stopReason: "completed" };
  const user = { id: "user", type: "message", role: "user", text: "继续" } as const;
  const reply = (text: string) =>
    ({ id: child.id + "reply", type: "message", role: "assistant", text }) as const;
  const state = {
    ...task({
      a: [user, child, reply("首轮")],
      b: [user, native("leaf", "running")],
      background: [child, reply("追问结果")],
    }),
    snapshotMetadata: { engine: "codex" },
  };
  const index = subagentIndex(state);
  expect(index.roots).toMatchObject([
    { status: "completed", message: "首轮" },
    { status: "completed", message: "追问结果" },
  ]);
  expect(index.turns.get("b")?.entries).toEqual([index.roots[1]]);
  const pending = subagentIndex({
    ...state,
    turnIds: ["a", "b"],
    pendingRequestsById: {
      q: {
        type: "permission",
        status: "pending",
        requestId: "q",
        acpSubagent: { sessionId: "leaf" },
      },
    },
  });
  expect(pending.roots[0]?.message).toBe("首轮");
  expect(pending.roots[1]).toMatchObject({ status: "approval", requestId: "q" });
  expect(pending.roots[1]?.message).toBeUndefined();
});

it("Codex 只折叠同一父会话的空等待记录，保留失败、有效输出和普通同名工具", () => {
  const wait = {
    type: "tool",
    id: "acp:tool:wait",
    name: "wait",
    status: "completed",
    input: { prompt: null, senderThreadId: "root", receiverThreadIds: [], agentsStates: {} },
  } as const;
  const state = {
    ...task({
      a: [
        native("leaf", "running"),
        wait,
        { ...wait, id: "acp:tool:failed", status: "failed" },
        { ...wait, id: "acp:tool:result", output: "结果" },
        { ...wait, id: "acp:tool:other", input: { ...wait.input, senderThreadId: "other" } },
        { ...wait, id: "acp:tool:plain", input: {} },
      ],
      b: [wait],
    }),
    snapshotMetadata: { engine: "codex" },
  };
  const index = subagentIndex(state);
  expect(index.turns.get("a")?.hidden).toEqual(new Set([JSON.stringify(["a", wait.id])]));
  expect(index.turns.get("b")?.hidden.size ?? 0).toBe(0);
});

it("Antigravity 的启动成功只确认派发，同回合空列表查询不重复显示或改变委派状态", () => {
  const launch = {
    ...delegate,
    name: "Run invoke_subagent",
    input: { Role: "检查文件", TypeName: "research", Prompt: "读 alpha.txt" },
  };
  const list = {
    ...delegate,
    id: "acp:tool:list",
    name: "Run manage_subagents",
    input: { Action: "list" },
  };
  const state = task({
    a: [
      { ...list, id: "acp:tool:before" },
      launch,
      { ...launch, id: "acp:tool:second", input: { ...launch.input, Prompt: "读 beta.txt" } },
      list,
      { ...list, id: "acp:tool:poll", status: "running" },
      { ...list, id: "acp:tool:error", status: "failed" },
      { ...list, id: "acp:tool:result", output: "有结果" },
      {
        ...list,
        id: "acp:tool:file",
        outputAttachments: [
          { id: "file", kind: "text", name: "list.txt", mediaType: "text/plain", size: 1 },
        ],
      },
      { ...list, id: "acp:tool:target", input: { Action: "list", Role: "检查文件" } },
      { ...list, id: "acp:tool:stop", input: { Action: "stop" } },
      { id: "reply", type: "message", role: "assistant", text: "两个文件检查完毕" },
    ],
    b: [list],
  });
  const index = subagentIndex({ ...state, snapshotMetadata: { engine: "acp-antigravity-acp" } });
  expect(index.roots).toMatchObject([
    { status: "dispatched", nickname: "检查文件", prompt: "读 alpha.txt" },
    { status: "dispatched", nickname: "检查文件", prompt: "读 beta.txt" },
  ]);
  expect(index.turns.get("a")?.hidden).toEqual(
    new Set(
      [launch.id, "acp:tool:second", list.id, "acp:tool:poll"].map((id) =>
        JSON.stringify(["a", id]),
      ),
    ),
  );
  expect(index.turns.get("b")?.hidden.size ?? 0).toBe(0);
  expect(subagentIndex(task({ a: [launch, list] })).turns.get("a")?.hidden.size).toBe(1);
});

it("同名工具按回合隔离，只有明确的原生会话标识才能合并，回执与真实结果分开", () => {
  const receipt = { metadata: { sessionID: "child", status: "running" } };
  const index = subagentIndex(
    task({
      a: [{ ...delegate, output: receipt }, native("child", "running")],
      b: [{ ...delegate, output: JSON.stringify({ metadata: { sessionID: "other" } }) }],
      c: [
        { ...delegate, output: [{ type: "content", content: { type: "text", text: "检查完毕" } }] },
      ],
      d: [{ ...delegate, output: { metadata: { status: "running" } } }],
    }),
  );
  expect(index.roots).toMatchObject([
    { status: "running", nickname: "child", prompt: "read" },
    { status: "dispatched" },
    { status: "completed", message: "检查完毕" },
    { status: "dispatched" },
  ]);
  expect(index.turns.get("a")?.entries).toHaveLength(1);
});

it("Claude 的授权占位和交接回执不重复计数，保留失败、真实输出和缺少原生公告的调用", () => {
  const input = { description: "检查文件", subagent_type: "Explore", prompt: "读取文件" };
  const call = { ...delegate, name: input.description, input };
  const text = `This agent's report was delivered to you as a message from "leaf" (its SubagentHandback call). Read it there; it is not repeated here.\n`;
  const receipt = { ...call, output: [{ type: "content", content: { type: "text", text } }] };
  const child = { ...native("leaf", "idle"), stopReason: "completed" };
  const index = subagentIndex({
    ...task({
      a: [{ ...call, status: "pending", output: input.prompt }, native("working", "running")],
      b: [
        receipt,
        child,
        { id: child.id + "reply", type: "message", role: "assistant", text: "子报告" },
        { ...call, id: "acp:tool:failed", status: "failed", output: "启动失败" },
        { ...call, id: "acp:tool:result", output: text + "其他结果" },
      ],
      c: [receipt],
    }),
    snapshotMetadata: { engine: "claude" },
  });
  expect(index.turns.get("a")?.entries).toMatchObject([{ status: "running" }]);
  expect(index.turns.get("b")?.entries).toMatchObject([
    { taskId: child.id, status: "completed", message: "子报告" },
    { status: "failed", message: "启动失败" },
    { status: "completed", message: text.trim() + " 其他结果" },
  ]);
  expect(index.turns.get("c")?.entries).toHaveLength(1);
  for (const id of ["a", "b"]) {
    expect(index.turns.get(id)?.hidden.has(JSON.stringify([id, call.id]))).toBe(true);
  }
  const linked = subagentIndex({
    ...task({ a: [receipt, { ...child, parentToolCallId: "delegate" }] }),
    snapshotMetadata: { engine: "claude" },
  });
  const origin = JSON.stringify([JSON.stringify(["a", call.id]), call.id]);
  expect(linked.byOrigin.get(origin)).toBe(linked.roots[0]);
  expect(linked.roots).toMatchObject([{ taskId: child.id, prompt: input.prompt }]);
  expect(linked.roots[0]?.operations).toBeUndefined();
});

it("CodeFree O 只按本回合的父工具调用关联子会话，原始回执不重复显示为委派", () => {
  const input = { description: "查找标记", subagent_type: "explore", prompt: "读取文件" };
  const call = {
    ...delegate,
    name: input.description,
    input,
    output: '<task id="ses_child" state="completed">\n<task_result>\n标记\n</task_result>\n</task>',
  };
  const child = {
    ...native("ses_child", "idle"),
    parentToolCallId: "delegate",
    title: input.description,
    stopReason: "end_turn",
  };
  const index = subagentIndex(
    task({
      a: [
        call,
        child,
        { id: child.id + "reply", type: "message", role: "assistant", text: "标记" },
      ],
      b: [{ ...call, status: "running", output: undefined }],
    }),
  );
  expect(index.roots).toMatchObject([
    { taskId: child.id, message: "标记", prompt: "读取文件", operations: [{ item: call }] },
    { taskId: call.id, status: "running" },
  ]);
  expect(index.turns.get("a")?.entries).toHaveLength(1);
  const legacy = subagentIndex(task({ a: [call] }));
  expect(legacy.roots[0]?.message).toBe("标记");
  const partial = call.output.slice(0, -1);
  expect(subagentIndex(task({ a: [{ ...call, output: partial }] })).roots[0]?.message).toContain(
    "<task_result>",
  );
});

it("没有新委派时复用索引，不重读历史条目或拼接增量", () => {
  const state = task({
    history: [native("child", "running")],
    current: [{ id: "acp:tool:read", name: "read", type: "tool", status: "running" }],
  });
  const first = subagentIndex(state);
  expect(subagentIndex(state)).toBe(first);
  expect(
    subagentIndex({ ...state, itemKeysByTurnId: { ...state.itemKeysByTurnId, current: [] } }),
  ).toBe(first);
  expect(
    state.itemStoresByKey.get(state.itemKeysByTurnId["history"]?.[0] ?? "")?.peek,
  ).toHaveBeenCalledTimes(1);
});

it("首次派发后补到子会话公告，已打开的详情继续跟随原生状态", () => {
  const receipt = { ...delegate, output: { metadata: { sessionID: "child" } } };
  const before = subagentIndex(task({ a: [receipt] })).roots[0];
  const after = subagentIndex(task({ a: [receipt], b: [native("child", "running")] }));
  expect(after.byOrigin.get(before?.origin ?? "")).toBe(after.roots[0]);
  expect(after.roots[0]?.status).toBe("running");
});

it("同回合追加普通工具不重建委派，控制操作失败保留错误，不改变已确认的子任务结论", () => {
  const state = task({
    a: [
      tool("agent/spawn", "completed", "已审查"),
      { type: "tool", name: "read", id: "acp:tool:read", status: "running" },
    ],
  });
  const first = subagentIndex(state);
  expect(
    subagentIndex({
      ...state,
      itemKeysByTurnId: { a: state.itemKeysByTurnId["a"]?.slice(0, 1) ?? [] },
    }),
  ).toBe(first);
  const failed = subagentIndex(
    task({
      a: [tool("agent/spawn", "completed", "已审查")],
      b: [{ ...tool("agent/wait", "running"), status: "failed" }],
    }),
  );
  expect(failed.roots[0]).toMatchObject({ status: "completed", message: "已审查" });
  expect(failed.turns.get("b")?.hidden.size ?? 0).toBe(0);
});
