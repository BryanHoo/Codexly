import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const prompts = new Map();
const approvals = new Map();
const workspaces = new Map();
const control = process.env["CODEXLY_FIXTURE_CONTROL"];
const native = process.argv.at(-1) === "app-server" && process.argv[2] !== "acp-eval";
const engine = native ? "codex" : process.argv[2];
if (engine === "codex" && !native) process.exit(1);
if (control && engine) {
  if (process.platform === "win32") process.chdir(control);
  appendFileSync(join(control, "launches"), engine + "\n");
  if (engine === "codex" && existsSync(join(control, "codex-offline"))) process.exit(1);
  while (existsSync(join(control, engine + "-restore")))
    await new Promise((resolve) => setTimeout(resolve, 20));
}
const configOptions = [
  {
    id: "model",
    name: "模型",
    category: "model",
    type: "select",
    currentValue: "gpt-5.6-sol",
    options: [{ value: "gpt-5.6-sol", name: "gpt-5.6-sol" }],
  },
];
if (engine === "acp-fixture") configOptions[0].options.push({ value: "second", name: "协作模型" });
const send = (message) =>
  process.stdout.write(JSON.stringify(native ? message : { jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, payload) =>
  send({
    method: "session/update",
    params: { sessionId, update: payload },
  });
const text = (sessionId, value) =>
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    messageId: "assistant",
    content: { type: "text", text: value },
  });

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method && approvals.has(id)) {
    const finish = approvals.get(id);
    approvals.delete(id);
    return finish(result?.outcome?.optionId);
  }
  const reply = (result) => send({ id, result });
  if (native) return appServer({ id, method, params }, reply);
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentInfo: { name: "fixture-acp", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
          _meta: { authStatus: 1 },
        },
        authMethods: [],
      });
      // 通过真实 ACP 身份通知声明测试账号已连接，避免首次配置依赖宿主的 Codex 凭据。
      send({
        method: "_auth/status_update",
        params: { authStatus: { kind: "account", label: "Fixture ACP" } },
      });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      workspaces.set(sessionId, params.cwd);
      reply({ sessionId, configOptions });
      update(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "goal", description: "Set a goal", input: { hint: "objective" } },
          { name: "fixture-check", description: "Check the workspace" },
        ],
      });
      break;
    }
    case "session/load":
      workspaces.set(params.sessionId, params.cwd);
      if (process.env["CODEXLY_FIXTURE_CONTROL"])
        appendFileSync(
          join(process.env["CODEXLY_FIXTURE_CONTROL"], "loaded"),
          params.sessionId + "\n",
        );
      if (params.sessionId === "fixture-existing") {
        update(params.sessionId, {
          sessionUpdate: "user_message_chunk",
          messageId: "seed",
          content: { type: "text", text: "ACP 历史输入" },
        });
        text(params.sessionId, "ACP 历史回复");
      }
      reply({ configOptions });
      break;
    case "session/set_config_option":
      reply({
        configOptions: configOptions.map((option) =>
          option.id === params.configId &&
          option.options.some(({ value }) => value === params.value)
            ? { ...option, currentValue: params.value }
            : option,
        ),
      });
      break;
    case "session/close":
      workspaces.delete(params.sessionId);
      reply({});
      break;
    case "session/prompt":
      return promptReply(params.sessionId, params.prompt, text, reply);
    case "session/cancel":
      return cancel(params.sessionId);
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
  }
});

// 协议只在测试的外部进程处替换。相同输入经两个服务端分别发出原生帧，
// 由生产宿主完成握手、流式投影、历史持久化和取消。
function appServer({ id, method, params }, reply) {
  const threadId = params?.threadId ?? randomUUID();
  const model = configOptions[0].currentValue;
  switch (method) {
    case "initialize":
      if (params.protocolVersion || !params.capabilities?.experimentalApi) process.exit(2);
      return reply({ userAgent: "codexly/0.180.0 (fixture)" });
    case "initialized":
      return;
    case "account/read":
      return reply({
        account: { type: "chatgpt", email: "fixture@example.test", planType: "plus" },
      });
    case "config/read":
      return reply({ config: { model, model_provider: "openai", sandbox_mode: "read-only" } });
    case "permissionProfile/list":
      return reply({
        data: [
          { id: ":read-only", allowed: true },
          { id: ":workspace", allowed: true },
        ],
      });
    case "configRequirements/read":
    case "thread/name/set":
    case "thread/archive":
    case "thread/settings/update":
      return reply({});
    case "thread/list":
    case "collaborationMode/list":
      return reply({ data: [] });
    case "model/list":
      return reply({ data: [{ id: model, model, displayName: model, isDefault: true }] });
    case "skills/list":
      return reply({
        data: [
          {
            cwd: params.cwds[0],
            skills: [{ name: "fixture-check", description: "Check the workspace", enabled: true }],
          },
        ],
      });
    case "thread/goal/get":
      return reply({ goal: null });
    case "thread/goal/set": {
      const goal = {
        threadId,
        objective: params.objective,
        status: params.status,
        createdAt: 1700000000,
        updatedAt: 1700000000,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        tokenBudget: null,
      };
      reply({ goal });
      return nativeTurn({ threadId, input: [] });
    }
    case "thread/read":
      return reply({ thread: { id: threadId, historyMode: "paginated" } });
    case "thread/turns/list":
      return reply({
        data:
          threadId === "fixture-existing"
            ? [
                {
                  id: "history",
                  status: "completed",
                  items: [
                    {
                      type: "userMessage",
                      id: "seed",
                      content: [{ type: "text", text: "ACP 历史输入" }],
                    },
                    { type: "agentMessage", id: "old", text: "ACP 历史回复" },
                  ],
                },
              ]
            : [],
      });
    case "thread/start":
    case "thread/resume":
      if (method === "thread/resume" && control)
        appendFileSync(join(control, "loaded"), threadId + "\n");
      workspaces.set(threadId, params.cwd);
      return reply({
        thread: { id: threadId, cwd: params.cwd, ephemeral: params.ephemeral === true },
        model,
        activePermissionProfile: { id: params.permissions },
        sandbox: { type: "readOnly" },
      });
    case "turn/start":
      return nativeTurn(params, reply);
    case "turn/interrupt":
      cancel(threadId);
      return reply({});
    case "thread/unsubscribe":
      workspaces.delete(threadId);
      reply({ status: "unsubscribed" });
      return send({ method: "thread/closed", params: { threadId } });
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
  }
}

function nativeTurn({ threadId, input, outputSchema }, reply) {
  const turnId = randomUUID();
  const emit = (method, fields) => send({ method, params: { threadId, turnId, ...fields } });
  const turn = { id: turnId, status: "inProgress" };
  reply?.({ turn });
  emit("turn/started", { turn });
  if (input.length > 0)
    emit("item/completed", { item: { type: "userMessage", id: randomUUID(), content: input } });
  const item = { type: "agentMessage", id: randomUUID(), text: "" };
  const stream = (_, delta) => {
    item.text += delta;
    emit("item/agentMessage/delta", { itemId: item.id, delta });
  };
  const finish = ({ stopReason }) => {
    if (item.text) emit("item/completed", { item });
    emit("turn/completed", {
      turn: { id: turnId, status: stopReason === "cancelled" ? "interrupted" : "completed" },
    });
  };
  if (outputSchema?.properties.title) {
    stream(threadId, JSON.stringify({ title: "自动任务标题" }));
    return finish({ stopReason: "end_turn" });
  }
  return promptReply(threadId, input, stream, finish);
}

function cancel(sessionId) {
  const finish = prompts.get(sessionId);
  if (!finish) return;
  if (control && existsSync(join(control, "hold-generation")))
    appendFileSync(join(control, "generation"), "cancel ");
  prompts.delete(sessionId);
  finish({ stopReason: "cancelled" });
}

async function promptReply(sessionId, prompt, text, reply) {
  const input = prompt
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n");
  if (engine === "acp-eval" && control) {
    // 只在评测专用登记下接收合成素材，普通测试不会触发模型请求。
    const model = process.env.CODEXLY_EVAL_MODEL?.trim();
    const output = model ? await generateLocally(model, input) : process.argv[3];
    writeFileSync(join(control, "sample.json"), JSON.stringify({ prompt: input, output }));
    text(sessionId, output);
    reply({ stopReason: "end_turn" });
    return;
  }
  if (
    native &&
    !control &&
    input.includes("检查 README") &&
    (input.includes("Conventional Commit") || input.includes("Rewrite the supplied prompt"))
  ) {
    text(
      sessionId,
      JSON.stringify({
        message: input.includes("Conventional Commit") ? "docs: update README" : "优化后的正文",
      }),
    );
    return reply({ stopReason: "end_turn" });
  }
  if (input.includes("Selected changes:") || input.includes("测试优化请求")) {
    if (control && existsSync(join(control, "hold-generation"))) {
      prompts.set(sessionId, reply);
      appendFileSync(join(control, "generation"), "start ");
      return;
    }
    text(
      sessionId,
      JSON.stringify({
        message: input.includes("Selected changes:") ? "fix: 同步变更" : "优化完成",
      }),
    );
    reply({ stopReason: "end_turn" });
    return;
  }
  if (input === "三端增量测量") {
    // 每批独立写入八个协议帧，序号与发出时间随正文通过真实宿主，允许后台合并相邻增量。
    let index = 0;
    const timer = setInterval(() => {
      for (let i = 0; i < 8; i++) text(sessionId, index++ + "," + Date.now() + ";");
      if (index === 2000) {
        clearInterval(timer);
        reply({ stopReason: "end_turn" });
      }
    }, 8);
    return;
  }
  if (input === "迁移验收长回复") {
    // Windows 会切换进程工作目录以释放文件锁，输出应跟随 ACP 会话目录。
    const report = join(workspaces.get(sessionId), "验收报告.txt");
    // 覆盖两分钟离线窗口，拆开发送代码围栏，让真实客户端处理未闭合的 Markdown。
    let index = 0;
    const timer = setInterval(() => {
      text(sessionId, "## 章节 " + index + "\n\n" + "持续生成正文。".repeat(64) + "\n\n```ts\n");
      text(sessionId, "const value = " + index + ";\n```\n\n");
      if (++index === 135) {
        clearInterval(timer);
        writeFileSync(report, "完整报告\n");
        text(sessionId, "[验收报告.txt](验收报告.txt)");
        reply({ stopReason: "end_turn" });
      }
    }, 1000);
    return;
  }
  if (!native && input === "双端审批") {
    const id = randomUUID();
    approvals.set(id, (option) => {
      text(sessionId, "审批结果 " + option);
      reply({ stopReason: "end_turn" });
    });
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "edit", title: "编辑示例文档" },
        options: [
          { optionId: "once", kind: "allow_once", name: "本次允许" },
          { optionId: "deny", kind: "reject_once", name: "本次拒绝" },
        ],
      },
    });
    return;
  }
  if (input === "等待中断") {
    text(sessionId, "正在处理");
    prompts.set(sessionId, reply);
    return;
  }
  text(sessionId, "流式");
  setTimeout(() => {
    text(sessionId, "回复完成");
    reply({ stopReason: "end_turn" });
  }, 35);
}

async function generateLocally(model, prompt) {
  // Ollama 只接收合成素材和生产 Prompt。保持自由输出，才能测出模型是否遵守 JSON 约定。
  const result = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      options: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!result.ok) throw new Error(`Ollama ${model} 返回 HTTP ${String(result.status)}`);
  const body = await result.json();
  if (typeof body.message?.content !== "string" || body.message.tool_calls?.length)
    throw new Error("本地模型必须返回文本且不能调用工具");
  return body.message.content;
}
