import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const configOptions = [
  {
    id: "model",
    name: "Scenario",
    category: "model",
    type: "select",
    currentValue: "showcase",
    options: [{ value: "showcase", name: "showcase" }],
  },
];
const turns = new Map();
const permissions = new Map();
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const error = (id, code, message) => send({ id, error: { code, message } });

async function showcase(sessionId, signal) {
  const update = (payload) =>
    send({ method: "session/update", params: { sessionId, update: payload } });
  const chunk = (sessionUpdate, text) => update({ sessionUpdate, content: { type: "text", text } });
  const thought = (text) => chunk("agent_thought_chunk", text);
  const message = (text) => chunk("agent_message_chunk", text);
  const pause = () => delay(70, undefined, { signal });
  const plan = (status) =>
    update({
      sessionUpdate: "plan",
      entries: [
        { content: "检查工作区布局", priority: "high", status: "completed" },
        { content: "预览示例变更", priority: "medium", status },
      ],
    });
  thought("正在检查布局、滚动位置与工具详情。");
  await pause();
  thought("\n接下来会展示分阶段计划和一次模拟审批。");
  plan("in_progress");
  await pause();

  const tool = {
    toolCallId: "replay-check",
    title: "预览示例命令",
    kind: "execute",
    status: "pending",
    rawInput: { command: "check-layout --preview" },
    _meta: { "codexly.dev/commandOutput": true },
  };
  update({ sessionUpdate: "tool_call", ...tool });
  const id = randomUUID();
  const approval = Promise.withResolvers();
  permissions.set(id, approval.resolve);
  const cancel = () => approval.resolve(null);
  signal.addEventListener("abort", cancel, { once: true });
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: tool,
      options: [
        { optionId: "allow", kind: "allow_once", name: "允许一次" },
        { optionId: "deny", kind: "reject_once", name: "拒绝" },
      ],
    },
  });
  const decision = await approval.promise;
  permissions.delete(id);
  signal.removeEventListener("abort", cancel);
  signal.throwIfAborted();
  const allowed = decision?.outcome?.optionId === "allow";
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: tool.toolCallId,
    status: allowed ? "in_progress" : "failed",
  });
  await pause();
  if (allowed) {
    // 固定批次模拟 stdout。原始日志帧只进入宿主独立缓冲区。
    for (let batch = 0; batch < 16; batch++) {
      const delta = Array.from(
        { length: 40 },
        (_, line) =>
          `replay: layout check ${String(batch * 40 + line + 1).padStart(3, "0")} passed\n`,
      ).join("");
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: tool.toolCallId,
        _meta: { "codexly.dev/commandOutputDelta": delta },
      });
      await delay(250, undefined, { signal });
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, status: "completed" });
  }
  update({
    sessionUpdate: "tool_call",
    toolCallId: "replay-diff",
    title: "生成示例 Diff",
    kind: "edit",
    status: "completed",
    rawOutput: "已生成示例补丁",
    content: Array.from({ length: 6 }, (_, file) => ({
      type: "diff",
      path: `replay/example-${file + 1}.ts`,
      oldText: Array.from(
        { length: 90 },
        (_, line) => `export const row${line} = "before";\n`,
      ).join(""),
      newText: Array.from({ length: 90 }, (_, line) => `export const row${line} = "after";\n`).join(
        "",
      ),
    })),
  });
  plan("completed");
  message(
    "## Replay showcase\n\n这是本地 ACP 回放。\n\n- 思考与计划\n- 审批、日志和文件差异\n\n```typescript\n",
  );
  for (let block = 0; block < 12; block++) {
    await pause();
    message(
      Array.from(
        { length: 10 },
        (_, index) => `export const row${block * 10 + index} = { ready: true };\n`,
      ).join(""),
    );
  }
  message("```\n\n**Replay showcase complete**");
}

const input = createInterface({ input: process.stdin });
input.on("close", () => {
  for (const turn of turns.values()) turn.abort();
});
input.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (body) => send({ id, result: body });
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentInfo: { name: "Replay (dev)", version: "1.0.0" },
        agentCapabilities: {
          sessionCapabilities: { close: {}, resume: {} },
          _meta: { authStatus: 1 },
        },
        authMethods: [],
      });
      send({
        method: "_auth/status_update",
        params: { authStatus: { kind: "account", label: "Replay (dev)" } },
      });
      break;
    case "session/new":
      reply({ sessionId: randomUUID(), configOptions });
      break;
    case "session/resume":
    case "session/set_config_option":
      reply({ configOptions });
      break;
    case "session/cancel":
    case "session/close":
      turns.get(params.sessionId)?.abort();
      if (id !== undefined) reply({});
      break;
    case "session/prompt": {
      const { sessionId } = params;
      if (turns.has(sessionId)) return error(id, -32600, "Replay turn already running");
      const turn = new AbortController();
      turns.set(sessionId, turn);
      void showcase(sessionId, turn.signal)
        .then(
          () => reply({ stopReason: "end_turn" }),
          () =>
            turn.signal.aborted
              ? reply({ stopReason: "cancelled" })
              : error(id, -32603, "Replay failed"),
        )
        .finally(() => turns.delete(sessionId));
      break;
    }
    case undefined:
      permissions.get(id)?.(result);
      break;
    default:
      if (id !== undefined) error(id, -32601, "Method not found");
  }
});
