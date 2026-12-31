import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const prompts = new Map();
const workspaces = new Map();
const control = process.env["CODEXLY_FIXTURE_CONTROL"];
const engine = process.argv[2];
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
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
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

// 测试 Agent 使用与生产宿主相同的 ACP v1 stdio 通道，事件由共享 Provider 投影。
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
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
      reply({ configOptions });
      break;
    case "session/close":
      workspaces.delete(params.sessionId);
      reply({});
      break;
    case "session/prompt": {
      const { sessionId, prompt } = params;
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
      if (input.includes("Selected changes:") || input.includes("测试优化请求")) {
        if (control && existsSync(join(control, "hold-generation"))) {
          prompts.set(sessionId, id);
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
      if (input === "迁移验收长回复") {
        // Windows 会切换进程工作目录以释放文件锁，输出应跟随 ACP 会话目录。
        const report = join(workspaces.get(sessionId), "验收报告.txt");
        // 覆盖两分钟离线窗口，拆开发送代码围栏，让真实客户端处理未闭合的 Markdown。
        let index = 0;
        const timer = setInterval(() => {
          text(
            sessionId,
            "## 章节 " + index + "\n\n" + "持续生成正文。".repeat(64) + "\n\n```ts\n",
          );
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
      if (input === "等待中断") {
        text(sessionId, "正在处理");
        prompts.set(sessionId, id);
        return;
      }
      text(sessionId, "流式");
      setTimeout(() => {
        text(sessionId, "回复完成");
        reply({ stopReason: "end_turn" });
      }, 35);
      break;
    }
    case "session/cancel": {
      const promptId = prompts.get(params.sessionId);
      if (promptId !== undefined) {
        if (control && existsSync(join(control, "hold-generation")))
          appendFileSync(join(control, "generation"), "cancel ");
        prompts.delete(params.sessionId);
        send({ id: promptId, result: { stopReason: "cancelled" } });
      }
      break;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
  }
});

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
