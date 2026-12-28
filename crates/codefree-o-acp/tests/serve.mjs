import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

assert.deepEqual(process.argv.slice(-5), ["serve", "--hostname", "127.0.0.1", "--port", "0"]);
const auth = Buffer.from("codexly:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
let signedIn = !process.env.SIGNED_OUT;
const model = existsSync("refresh") ? "new" : "old";
const sessions = new Map();
const histories = new Map();
const mcp = [];
let stream,
  sequence = 0;
const server = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Basic " + auth);
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  const directory = url.searchParams.get("directory");
  const send = (value) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = body ? JSON.parse(body) : null;
  if (path === "/global/health") return send({ version: "1.13.0" });
  if (path === "/codefree/auth/status") return send({ authenticated: signedIn });
  if (path === "/instance/dispose") {
    assert.equal(req.method, "POST");
    writeFileSync(join(directory, "disposing"), "1");
    if (existsSync(join(directory, "pause"))) {
      while (!existsSync(join(directory, "continue"))) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    writeFileSync(join(directory, "disposed"), "1");
    return send(true);
  }
  if (path === "/codefree/auth/login" || path === "/codefree/auth/logout") {
    signedIn = path.endsWith("login");
    return send({ authenticated: signedIn });
  }
  if (path === "/config/providers")
    return send({
      providers: [
        {
          id: "p",
          models: { [model]: { name: model, limit: { context: 4096 }, variants: { high: {} } } },
        },
      ],
      default: { p: model },
    });
  if (path === "/agent")
    return send([
      { name: existsSync(join(directory, "disposed")) ? "updated" : "build" },
      { name: "hidden", hidden: true },
    ]);
  if (path === "/mcp") {
    if (!data) return send({});
    if (data.name === "local")
      assert.deepEqual(data.config, {
        type: "local",
        command: ["node", "service"],
        environment: { KEY: "value" },
        cwd: directory,
      });
    if (data.name === "remote")
      assert.deepEqual(data.config, {
        type: "remote",
        url: "https://example.invalid",
        headers: { Accept: "test" },
      });
    mcp.push(data.name);
    return send({ [data.name]: { status: "connected" } });
  }
  if (path === "/command") {
    if (mcp.length) {
      // 模拟一直不返回的企业命令目录。关闭私有会话时连接应立即断开。
      writeFileSync("mcp-port", String(server.address().port));
      return;
    }
    return send([{ name: "test", description: "测试" }]);
  }
  if (path === "/api/aebackend/quota/v1/me") return send({ fiveHour: { usagePercent: 25 } });
  if (path === "/api/session") {
    assert.equal(url.searchParams.get("cursor"), "");
    return send({
      data: [
        { id: "s1", location: { directory }, title: "会话", time: { updated: 1700000000000 } },
      ],
      cursor: { next: "two" },
    });
  }
  if (path === "/session" || path.endsWith("/fork")) {
    const record = {
      id: mcp.length ? mcp.join("-") : "s" + ++sequence,
      directory,
      metadata: { native: true, ...data.metadata },
      permission: data.permission,
    };
    sessions.set(record.id, record);
    return send(record);
  }
  if (path === "/event") {
    stream = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
    return;
  }
  const id = path.split("/")[2];
  const event = (type, properties = {}, sessionID = id) =>
    stream.write(
      "data:" + JSON.stringify({ type, properties: { sessionID, ...properties } }) + "\n\n",
    );
  if (path.endsWith("/message") && req.method === "POST") {
    assert.equal(data.noReply, true);
    assert.equal(data.agent, "build");
    assert.deepEqual(data.model, { providerID: "p", modelID: model });
    if (data.parts[0].text === "late") {
      event("session.idle");
      return;
    }
    if (data.parts[0].text === "wrong")
      return send({ info: { role: "user", sessionID: "other", id: "u2" } });
    assert.deepEqual(data.parts, [
      { type: "text", text: "引导" },
      { type: "file", mime: "image/png", url: "data:image/png;base64,eA==" },
    ]);
    return send({ info: { role: "user", sessionID: id, id: "u2" } });
  }
  if (path.endsWith("/children"))
    return send([...sessions.values()].filter((s) => s.parentID === id));
  if (path.endsWith("/message") && histories.has(id)) return send(histories.get(id));
  if (path.endsWith("/message"))
    return send([
      { info: { role: "user" }, parts: [{ type: "text", messageID: "m", text: "历史" }] },
    ]);
  if (path.endsWith("/abort")) return send(true);
  if (path.endsWith("/summarize")) return send(true);
  if (path.endsWith("/model")) return send(true);
  if (path.endsWith("/prompt_async") || path.endsWith("/command")) {
    const action = data.command ?? data.parts[0].text;
    if (action === "http")
      return res
        .writeHead(426, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "请升级" } }));
    if (action === "sse")
      event("session.error", {
        error: { data: { responseBody: JSON.stringify({ error: { message: "请升级" } }) } },
      });
    res.writeHead(204).end();
    event("permission.asked", {}, "other");
    if (action === "delegate" || action === "cancel-child") {
      const info = { id: "assistant", role: "assistant" };
      const task = {
        type: "tool",
        tool: "task",
        callID: "delegate",
        messageID: info.id,
        state: {
          status: "running",
          input: { subagent_type: "explore", description: "查找标记", prompt: "读取文件" },
        },
      };
      event("message.updated", { info });
      event("message.part.updated", { part: task });
      const child = { id: "ses_child", parentID: id, directory };
      // 同一事件流中还可能有其他父会话的子代理，不能接管它的审批或输出。
      event("session.created", { info: { ...child, id: "foreign", parentID: "other" } }, "foreign");
      event("permission.asked", { id: "deny", permission: "bash" }, "foreign");
      sessions.set(child.id, child);
      event("session.created", { info: child }, child.id);
      task.state.metadata = { sessionId: child.id, parentSessionId: id };
      event("message.part.updated", { part: task });
      event("message.updated", { info }, child.id);
      if (action === "cancel-child") {
        event("permission.asked", { id: "perm", permission: "bash", patterns: ["pwd"] }, child.id);
        event("session.idle");
        return;
      }
      const read = {
        type: "tool",
        tool: "read",
        callID: "read",
        messageID: info.id,
        state: { status: "completed", output: "标记" },
      };
      const part = { type: "text", id: "p", messageID: info.id, text: "" };
      event("message.part.updated", { part: read }, child.id);
      event("message.part.updated", { part }, child.id);
      event(
        "message.part.delta",
        { partID: "p", messageID: info.id, field: "text", delta: "标" },
        child.id,
      );
      const answer = { ...part, text: "标记" };
      event("message.part.updated", { part: answer }, child.id);
      event("session.status", { status: { type: "idle" } }, child.id);
      event("session.idle", {}, child.id);
      task.state.status = "completed";
      task.state.output =
        '<task id="ses_child" state="completed">\n<task_result>\n标记\n</task_result>\n</task>';
      event("message.part.updated", { part: task });
      const reply = { ...part, text: "父回复" };
      event("message.part.updated", { part: reply });
      histories.set(child.id, [{ info, parts: [read, answer] }]);
      histories.set(id, [
        { info: { role: "user" }, parts: [{ type: "text", messageID: "u", text: "委派" }] },
        { info, parts: [task, reply] },
      ]);
      event("session.idle");
      return;
    }
    if (action === "steer") {
      event("message.updated", { info: { id: "u1", role: "user" } });
      event("message.part.updated", { part: { type: "text", messageID: "u1", text: action } });
      event("session.status", { status: { type: "busy" } });
      event("permission.asked", { id, permission: "bash", patterns: ["pwd"] });
      return;
    }
    if (action === "busy") {
      event("session.status", { status: { type: "busy" } });
      return;
    }
    if (action === "permission" || action === "hold") {
      event("permission.asked", { id, permission: "bash", patterns: ["pwd"] });
      return;
    }
    if (action === "question") {
      event("question.asked", {
        id,
        questions: [
          { question: "选哪个", header: "标题", options: [{ label: "A", description: "甲" }] },
        ],
      });
      return;
    }
    if (action === "refresh") writeFileSync("refresh", "1");
    if (action === "test") assert.equal(data.arguments, "arg");
    if (action === "model") assert.equal(data.model.modelID, model);
    event("message.updated", { info: { id: "m1", role: "assistant" } });
    const part = { type: "text", id: "p", messageID: "m1", text: "" };
    event("message.part.updated", { part });
    event("message.part.delta", { partID: "p", messageID: "m1", field: "text", delta: "你" });
    part.text = "你好" + model;
    event("message.part.updated", { part });
    event("message.part.updated", { part });
    event("message.updated", {
      info: {
        id: "m1",
        role: "assistant",
        finish: "stop",
        tokens: { input: 12, cache: { read: 1, write: 2 }, output: 4 },
      },
    });
    event("session.idle");
    return;
  }
  if (path.startsWith("/permission/") || path.startsWith("/question/")) {
    event("session.updated", { info: { title: JSON.stringify(data) } });
    event("session.idle");
    return send(true);
  }
  if (path.startsWith("/session/")) {
    const record = sessions.get(id);
    if (req.method === "PATCH") {
      assert.equal(data.metadata.native, true);
      Object.assign(record, data);
    }
    return send(record ?? true);
  }
  res.writeHead(404).end();
});
server.listen(0, "127.0.0.1", () =>
  console.log("listening on http://127.0.0.1:" + server.address().port),
);
