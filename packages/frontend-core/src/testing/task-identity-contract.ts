import type { AgentEvent, AgentItem } from "@codexly/protocol";
import { expect, test } from "vitest";
import { fixtureTurn, response, timestamp, type Response } from "./task-fixture.js";

type Message = Extract<AgentItem, { type: "message" }>;
type Tool = Extract<AgentItem, { type: "tool" }>;
const message = (id: string, text = "Hello", aliases?: string[]): Message => ({
  id,
  type: "message",
  role: "assistant",
  text,
  ...(aliases === undefined ? {} : { identityAliases: aliases }),
});
const image = (id: string): Message => ({
  id,
  type: "message",
  role: "user",
  text: "",
  attachments: [
    { id: `image-${id}`, kind: "image", mediaType: "image/png", name: `${id}.png`, size: 100 },
  ],
});
const envelope = (sequence: number, sessionId = "session") => ({
  version: 2 as const,
  provider: "codex" as const,
  taskId: "task",
  turnId: "turn",
  timestamp,
  sessionId,
  sequence,
});
const completed = (item: AgentItem, sequence: number, sessionId = "session") => ({
  ...envelope(sequence, sessionId),
  type: "item.completed" as const,
  itemId: item.id,
  payload: { item },
});
interface ContractStore {
  getState(): {
    reconcile(response: Response): void;
    applyEvents(events: readonly AgentEvent[]): void;
    notices: readonly unknown[];
    retainedBytes: number;
    reconstructSnapshot():
      | {
          turns: readonly {
            id: string;
            items: readonly { id: string; status?: string }[];
            itemTimings?: Record<string, { startedAtMs?: number; completedAtMs?: number }>;
          }[];
          pendingRequests: readonly { requestId: string }[];
          turnsNextCursor: string | null;
        }
      | undefined;
  };
}

/** 两端注册同一组行为用例，防止平台副本再次产生身份与恢复语义差异。 */
export function taskIdentityContract(createStore: (initial: Response) => ContractStore): void {
  const ids = (store: ContractStore) =>
    store
      .getState()
      .reconstructSnapshot()
      ?.turns[0]?.items.map((item) => item.id);
  test.each(["Hello", "Hello world"])("不同 ID 的文本消息不能因内容 %s 合并", (text) => {
    const store = createStore(response([message("old")]));
    store.getState().reconcile(response([message("new", text)]));
    expect(ids(store)).toEqual(["old", "new"]);
  });
  test("相同媒体类型和大小的纯图片消息仍是独立实体", () => {
    const store = createStore(response([image("old")]));
    store.getState().reconcile(response([image("new")]));
    expect(ids(store)).toEqual(["old", "new"]);
  });
  test.each([
    message("canonical", "权威正文", ["old"]),
    { ...image("canonical"), identityAliases: ["old"] },
  ])("快照只依据明确别名接管旧实体 $id", (canonical) => {
    const store = createStore(
      response([canonical.attachments === undefined ? message("old") : image("old")]),
    );
    store.getState().reconcile(response([canonical]));
    expect(ids(store)).toEqual(["canonical"]);
    store.getState().reconcile(response([canonical]));
    expect(ids(store)).toEqual(["canonical"]);
  });
  test("单条完成事件按明确别名去重并保留原位置", () => {
    const store = createStore(response([message("old"), message("tail")]));
    store.getState().applyEvents([completed(message("canonical", "完成", ["old"]), 1)]);
    expect(ids(store)).toEqual(["canonical", "tail"]);
  });
  // 26ba43e9、a0956009、af17d8e4：任何一次省略别名都不能撤销已确认的等价关系。
  test.each(["snapshot", "item.started", "item.completed", "turn.completed"] as const)(
    "%s 与后续快照交替使用原生和持久 ID，回答始终唯一且原位",
    (type) => {
      const idsToReplay = ["native-answer", "persisted-answer"];
      const answer = {
        ...message("native-answer", "范围\n整个项目", ["persisted-answer"]),
        role: "user" as const,
      };
      const { identityAliases: _aliases, ...native } = answer;
      const tail = message("tail", "继续执行");
      // 穷举连续三次回执的身份，包括重复送达、双向切换和显式空别名。
      for (const first of idsToReplay)
        for (const second of idsToReplay)
          for (const third of idsToReplay) {
            const store = createStore(response([answer, tail]));
            for (const [index, id] of [first, second, third].entries()) {
              const sequence = index + 1;
              const item = { ...native, id, ...(index === 1 ? { identityAliases: [] } : {}) };
              if (type === "snapshot") {
                store.getState().reconcile(response([tail, item], "session", sequence));
              } else {
                store.getState().applyEvents([
                  type === "turn.completed"
                    ? {
                        ...envelope(sequence),
                        type,
                        payload: {
                          turn: { ...fixtureTurn(response([item, tail])), status: "completed" },
                        },
                      }
                    : { ...completed(item, sequence), type },
                ]);
              }
              expect(ids(store)).toEqual([id, "tail"]);
              if (type === "item.started" || type === "item.completed") {
                const canonical = {
                  ...item,
                  identityAliases: idsToReplay.filter((alias) => alias !== id),
                };
                const authoritative = createStore(response([canonical, tail], "session", sequence));
                expect(store.getState().retainedBytes).toBe(authoritative.getState().retainedBytes);
              }
            }
            for (const id of idsToReplay) {
              store.getState().reconcile(response([tail, { ...native, id }], "session", 3));
              expect(ids(store)).toEqual([id, "tail"]);
            }
          }
    },
  );
  test("别名接管释放旧正文的内存预算", () => {
    const canonical = message("canonical", "完成", ["old"]);
    const store = createStore(response([message("old", "长正文".repeat(10_000)), message("tail")]));
    store.getState().applyEvents([completed(canonical, 1)]);
    const authoritative = createStore(response([canonical, message("tail")], "session", 1));
    expect(store.getState().retainedBytes).toBe(authoritative.getState().retainedBytes);
  });
  test("终态回合按明确别名去重并保留迟到工具", () => {
    const tool: Tool = { id: "tool", type: "tool", name: "shell", status: "completed" };
    const store = createStore(response([message("old"), tool]));
    store.getState().applyEvents([
      {
        ...envelope(1),
        type: "turn.completed",
        payload: {
          turn: {
            ...fixtureTurn(response([message("canonical", "完成", ["old"])])),
            status: "completed",
          },
        },
      },
    ]);
    expect(ids(store)).toEqual(["canonical", "tool"]);
  });
  test("新进程的空 items 权威快照不能补回旧实时实体", () => {
    const store = createStore(response([message("old")]));
    store.getState().reconcile(response([], "restarted", 0));
    expect(ids(store)).toEqual([]);
    store.getState().applyEvents([completed(message("stale"), 99)]);
    expect(ids(store)).toEqual([]);
    store.getState().applyEvents([completed(message("fresh"), 1, "restarted")]);
    expect(ids(store)).toEqual(["fresh"]);
  });
  test("新 session 丢弃旧分页历史和游标", () => {
    const initial = response([message("old")]);
    initial.snapshot.turnsNextCursor = "old-cursor";
    initial.snapshot.turns.unshift({ ...fixtureTurn(initial), id: "older", items: [] });
    const store = createStore(initial);
    const incoming = response([], "restarted");
    incoming.snapshot.turnsNextCursor = "new-cursor";
    store.getState().reconcile(incoming);
    const snapshot = store.getState().reconstructSnapshot();
    expect(snapshot?.turns.map((turn) => turn.id)).toEqual(["turn"]);
    expect(snapshot?.turnsNextCursor).toBe("new-cursor");
  });
  test("同一 session 保留实时工具并接受快照之后的迟到完成事件", () => {
    const tool: Tool = { id: "tool", type: "tool", name: "shell", status: "running" };
    const store = createStore(response([message("old"), tool]));
    store.getState().reconcile(response([message("old")], "session", 1));
    expect(ids(store)).toEqual(["old", "tool"]);
    store.getState().applyEvents([completed({ ...tool, status: "completed" }, 2)]);
    expect(ids(store)).toEqual(["old", "tool"]);
    expect(store.getState().reconstructSnapshot()?.turns[0]?.items[1]?.status).toBe("completed");
  });
  test("新运行时清除旧审批、工具计时与警告，同会话警告可保留", () => {
    const initial = response([message("old")]);
    fixtureTurn(initial).itemTimings = { tool: { startedAtMs: 100 } };
    initial.snapshot.pendingRequests = [
      {
        type: "command_approval",
        kind: "command",
        requestId: "approval",
        projectId: "project",
        taskId: "task",
        turnId: "turn",
        itemId: "tool",
        createdAt: timestamp,
        expiresAt: null,
        status: "pending",
        command: "pwd",
        cwd: "/work",
        reason: null,
        networkAccess: null,
        availableDecisions: ["allow", "deny"],
      },
    ];
    const store = createStore(initial);
    store.getState().applyEvents([
      {
        ...envelope(1),
        type: "task.notice",
        payload: { code: "runtime_warning", level: "warning", message: "旧警告" },
      },
    ]);
    store.getState().reconcile(response([message("old")], "session", 2));
    expect(store.getState().notices).toHaveLength(1);
    expect(store.getState().reconstructSnapshot()?.turns[0]?.itemTimings?.["tool"]).toEqual({
      startedAtMs: 100,
    });
    store.getState().reconcile(response([], "restarted"));
    expect(store.getState().notices).toEqual([]);
    expect(store.getState().reconstructSnapshot()?.pendingRequests).toEqual([]);
    expect(store.getState().reconstructSnapshot()?.turns[0]?.itemTimings).toEqual({});
  });
}
