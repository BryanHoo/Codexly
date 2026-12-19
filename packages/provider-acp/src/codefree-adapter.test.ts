import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, it, expect, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { launchCatalogAgent } from "./catalog-agent.js";
import { CodefreeOutput } from "../../codefree-o-acp/src/codefree-turn.js";
import { buildCodefreeFixture } from "./codefree-test-support.js";
let cli: string;
beforeAll(async () => {
  const fixture = await buildCodefreeFixture();
  cli = fixture.cli;
  return fixture.cleanup;
});

it("事件增量和最终快照只投影一次", async () => {
  const chunks: string[] = [];
  const output = new CodefreeOutput((update) => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
      chunks.push(update.content.text);
    return Promise.resolve();
  });
  const part = {
    id: "p",
    type: "text",
    text: "",
    messageID: "m",
    tool: "",
    callID: "",
    state: { status: "" },
  };
  await output.part(part);
  await output.delta("p", "你");
  await output.part({ ...part, text: "你好" });
  await output.part({ ...part, text: "你好" });
  expect(chunks).toEqual(["你", "好"]);
});

it.each(["http", "sse"])("CodeFree O 的 %s 升级错误贯穿 ACP 回合和会话通知", async (source) => {
  const cwd = await mkdtemp(join(tmpdir(), "codefree-upgrade-error-"));
  const message = "当前版本过低，请升级 CodeFree O 后重试";
  const script = join(cwd, "serve.cjs");
  await writeFile(
    script,
    `
const message = ${JSON.stringify(message)};
const error = ${JSON.stringify(source)} === "sse"
  ? { name: "APIError", data: { message: "Upgrade Required", responseBody: JSON.stringify({ error: { message } }) } }
  : { error: { message } };
const responses = {
  "/global/health": { version: "1.11.2" },
  "/codefree/auth/status": { authenticated: true },
  "/config/providers": { providers: [], default: {} },
  "/agent": [],
  "/session": { id: "ses_test" },
  "/command": [],
  "/mcp": {},
  "/session/ses_test/abort": true,
};
const server = require("node:http").createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data:" + JSON.stringify({ type: "server.connected", properties: {} }) + "\\n\\n");
    if (${JSON.stringify(source)} === "sse") {
      res.end("data:" + JSON.stringify({ type: "session.error", properties: { sessionID: "ses_test", error } }) + "\\n\\n");
    }
    return;
  }
  if (path === "/session/ses_test/prompt_async") {
    if (${JSON.stringify(source)} === "http") res.writeHead(426, { "content-type": "application/json" }).end(JSON.stringify(error));
    else res.writeHead(204).end();
    return;
  }
  if (!(path in responses)) return res.writeHead(404).end();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(responses[path]));
});
server.listen(0, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + server.address().port));
`,
  );
  const updates: acp.SessionUpdate[] = [];
  try {
    const handle = await launchCatalogAgent(
      "acp-codefree-o",
      {
        command: process.execPath,
        args: [cli, script],
        env: { CODEFREE_O_PATH: process.execPath },
        cwd,
      },
      {
        onUpdate: ({ update }) => {
          updates.push(update);
        },
      },
    );
    try {
      const { sessionId } = await handle.connection.newSession({ cwd, mcpServers: [] });
      await expect(
        handle.connection.prompt({ sessionId, prompt: [{ type: "text", text: "test" }] }),
      ).rejects.toThrow(message);
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "notice",
          severity: "error",
          title: message,
        }),
      );
    } finally {
      await handle.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// 真实账号检查按需启用，普通测试和发布构建均不访问企业模型。
it.skipIf(process.env["CODEXLY_CODEFREE_LIVE"] !== "1")(
  "原生服务完成首轮并重放同一会话",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "codexly-codefree-"));
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const chunks: string[] = [],
      replayed: string[] = [];
    const handle = await launchCatalogAgent(
      "acp-codefree-o",
      {
        command: process.execPath,
        args: [cli],
        cwd,
        env: {
          CODEFREE_O_PATH: "codefree-o",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            command: {
              codexlycheck: { template: "只回复 OK。请勿调用工具。", description: "测试命令" },
            },
          }),
        },
      },
      {
        onUpdate: ({ update }, historical) => {
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
            (historical ? replayed : chunks).push(update.content.text);
        },
      },
    );
    try {
      const handshake = elapsed();
      const connection = handle.connection;
      const { sessionId, configOptions } = await connection.newSession({ cwd, mcpServers: [] });
      const ready = elapsed();
      const model = configOptions.find((o) => o.id === "model");
      if (model?.type !== "select") throw new Error("CodeFree O 未公布模型选项");
      // 模型目录由当前账号实时下发，默认按原生目录选择，允许指定仍在线的模型复测。
      const selected = process.env["CODEXLY_CODEFREE_TEST_MODEL"] ?? model.currentValue;
      const changed = await connection.setConfigOption(sessionId, "model", selected);
      expect(changed.configOptions.find((o) => o.id === "model")?.currentValue).toBe(selected);
      expect(configOptions.map((o) => o.id)).toContain("model");
      const result = await connection.prompt({
        sessionId,
        prompt: [{ type: "text", text: "只回复 OK。请勿调用工具。" }],
      });
      const complete = elapsed();
      expect(result.stopReason).toBe("end_turn");
      expect(chunks.join("").trim()).toContain("OK");
      await connection.closeSession(sessionId);
      await connection.resumeSession({ cwd, sessionId }, true);
      expect(replayed.join("")).toBe(chunks.join(""));
      const second = await connection.newSession({ cwd, mcpServers: [] });
      const listed = await connection.transport.agent.request(acp.methods.agent.session.list, {
        cwd,
      });
      expect(listed.sessions.map((s) => s.sessionId)).toContain(second.sessionId);
      await vi.waitFor(
        () => {
          expect(
            connection
              .readSessionState(second.sessionId)
              .availableCommands.some((c) => c.name === "codexlycheck"),
          ).toBe(true);
        },
        { timeout: 90000 },
      );
      const warm = elapsed();
      await connection.prompt({
        sessionId: second.sessionId,
        prompt: [{ type: "text", text: "/codexlycheck" }],
      });
      expect(chunks.join("").trim()).toMatch(/OK[\s\S]*OK/);
      const compact = await connection.prompt({
        sessionId: second.sessionId,
        prompt: [{ type: "text", text: "/compact" }],
      });
      expect(compact.stopReason).toBe("end_turn");
      await connection.deleteSession(second.sessionId);
      await connection.deleteSession(sessionId);
      console.info({ handshake, ready, complete, warmCommandAndCompaction: elapsed() - warm });
    } finally {
      await handle.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  210000,
);

// 使用最小 stdio MCP 对端验证企业 CLI 的真实注册结果，关闭后再次恢复原生会话。
it.skipIf(process.env["CODEXLY_CODEFREE_LIVE"] !== "1")(
  "隔离会话的 stdio 和 HTTP MCP、附加目录和分支",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "codefree-mcp-"));
    const extra = await mkdtemp(join(tmpdir(), "codefree-extra-"));
    // HTTP 和 stdio 服务都只向本次测试会话提供空工具目录。
    const http = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let body = "";
      req.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        const rpc = JSON.parse(body) as {
          id?: number;
          method: string;
          params?: { protocolVersion: string };
        };
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result =
          rpc.method === "initialize"
            ? {
                protocolVersion: rpc.params?.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "http-fixture", version: "1" },
              }
            : { tools: [] };
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("测试 MCP 地址无效");
    const handle = await launchCatalogAgent("acp-codefree-o", {
      command: process.execPath,
      args: [cli],
      env: { CODEFREE_O_PATH: "codefree-o" },
      cwd,
    });
    try {
      const peer = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const q=JSON.parse(line);if(q.id===undefined)return;
      const result=q.method==="initialize"?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"local-fixture",version:"1"}}:{tools:[]};
      console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result}));
    });`;
      const { connection } = handle;
      const session = await connection.newSession({
        cwd,
        additionalDirectories: [extra],
        mcpServers: [
          { name: "codexlytest", command: process.execPath, args: ["-e", peer], env: [] },
          {
            type: "http",
            name: "codexlyhttp",
            url: "http://127.0.0.1:" + String(address.port),
            headers: [],
          },
        ],
      });
      await connection.closeSession(session.sessionId);
      await expect(
        connection.resumeSession({ cwd: extra, sessionId: session.sessionId }),
      ).rejects.toThrow();
      await connection.resumeSession({ cwd, sessionId: session.sessionId, mcpServers: [] });
      const fork = await connection.forkSession({
        cwd,
        sessionId: session.sessionId,
        mcpServers: [],
      });
      expect(fork).not.toBe(session.sessionId);
      await connection.deleteSession(fork);
      await connection.deleteSession(session.sessionId);
    } finally {
      await handle.close();
      http.close();
      await Promise.all([
        rm(cwd, { recursive: true, force: true }),
        rm(extra, { recursive: true, force: true }),
      ]);
    }
  },
  120000,
);
