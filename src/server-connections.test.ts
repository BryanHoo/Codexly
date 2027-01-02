import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import WebSocket from "ws";
import type {
  ServerConnectionChange,
  ServerConnections,
} from "../packages/protocol/src/server-connections.js";
import { createRustWebServer, type WebOptions } from "./rust-web-server.js";

function connectionId(list: ServerConnections, index = 0) {
  const entry = list.data[index];
  if (!entry) throw new Error("Missing server");
  return entry.id;
}

const code = "direct-pairing-test";
const connections = "/v1/connections";
const lan = { access: { pairingCode: code } };

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "codexly-direct-")));
  const servers: ReturnType<typeof createRustWebServer>[] = [];
  const sockets: WebSocket[] = [];
  return {
    base,
    async start(name: string, options: Partial<WebOptions> = {}) {
      const root = join(base, name);
      const server = createRustWebServer(
        { staticRoot: join(root, "web"), standaloneCwd: base, ...options },
        root,
      );
      servers.push(server);
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      return { origin, server };
    },
    async subscribe(origin: string, prefix: string) {
      const ws = new WebSocket(origin.replace("http:", "ws:") + prefix + "/v1/workbench/events", {
        origin,
      });
      sockets.push(ws);
      const message = await once(ws, "message", { signal: AbortSignal.timeout(5000) });
      expect(JSON.parse(String(message[0]))).toEqual({ type: "workbench.ready" });
      return ws;
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      await Promise.all(servers.map((server) => server.close()));
      await rm(base, { force: true, recursive: true });
    },
  };
}

async function list(origin: string): Promise<ServerConnections> {
  const response = await fetch(origin + connections);
  expect(response.status).toBe(200);
  return response.json() as Promise<ServerConnections>;
}
function patch(origin: string, revision: string, change: ServerConnectionChange) {
  return fetch(origin + connections, {
    method: "PATCH",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ revision, change }),
  });
}
async function change(origin: string, action: ServerConnectionChange) {
  const response = await patch(origin, (await list(origin)).revision, action);
  const result = (await response.json()) as ServerConnections;
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}
const add = (name: string, address: string) => ({ type: "add", name, address, code }) as const;
function write(origin: string, path: string, body: unknown, key: string) {
  return fetch(origin + path, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
}

test("本机和 LAN 同时运行，A 与 B 相互添加也不能经 B 查询、订阅或操作 C", async () => {
  const f = await fixture();
  try {
    const { origin: a } = await f.start("a");
    const { origin: aLan } = await f.start("a", lan);
    const { origin: b } = await f.start("b");
    const { origin: bLan } = await f.start("b", lan);
    const { origin: cLan } = await f.start("c", lan);
    const { origin: proxy } = await f.start("proxy", { allowedHosts: ["codexly.example"] });
    expect((await fetch(a + "/v1/access")).headers.get("x-codexly-connections")).toBe("1");
    for (const url of [aLan, bLan, proxy]) {
      expect((await fetch(url + "/v1/access")).headers.has("x-codexly-connections")).toBe(false);
    }
    expect((await fetch(proxy + connections)).status).toBe(404);
    expect(
      (await fetch(a + connections, { headers: { "x-forwarded-for": "127.0.0.1" } })).status,
    ).toBe(403);
    expect((await fetch(a + connections, { method: "PATCH" })).status).toBe(403);
    const original = await list(a);
    for (const [address, reason] of [
      [aLan, "CONNECTION_SELF"],
      [b, "CONNECTION_NOT_LAN"],
      ["http://8.8.8.8:80", "INVALID_REQUEST"],
      [bLan + "/v1", "INVALID_REQUEST"],
    ] as const) {
      expect(
        await (await patch(a, original.revision, add("invalid", address))).json(),
      ).toMatchObject({ code: reason });
    }
    expect(
      await (await patch(a, original.revision, { ...add("B", bLan), code: "wrong" })).json(),
    ).toMatchObject({ code: "PAIRING_FAILED" });
    const downstream = await change(b, add("C", cLan));
    const cId = connectionId(downstream);
    const local = await f.subscribe(a, "");
    const notify = once(local, "message", { signal: AbortSignal.timeout(3000) });
    const added = await change(a, add("B", bLan));
    expect(JSON.parse(String((await notify)[0]))).toEqual({ type: "connections.changed" });
    const id = connectionId(added);
    const prefix = connections + "/" + id;
    expect(added.data).toEqual([{ id, name: "B", enabled: true, address: bLan }]);
    const file = join(f.base, "a", ".connections-v1.json");
    expect(await readFile(file, "utf8")).not.toContain(code);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
    expect((await patch(a, original.revision, { type: "remove", id })).status).toBe(409);
    expect(await (await patch(a, added.revision, add("again", bLan))).json()).toMatchObject({
      code: "CONNECTION_DUPLICATE",
    });
    expect(
      await (
        await patch(a, added.revision, { type: "edit", id, name: "B", address: cLan, code })
      ).json(),
    ).toMatchObject({ code: "CONNECTION_IDENTITY_CHANGED" });
    const pair = await write(bLan, "/v1/access/pair", { code }, "test");
    const cookie = pair.headers.get("set-cookie")?.split(";")[0] ?? "";
    for (const path of [connections, connections + "/" + cId + "/v1/projects"]) {
      expect((await fetch(bLan + path, { headers: { cookie } })).status).toBe(404);
      expect((await fetch(a + prefix + path)).status).toBe(404);
    }
    expect(
      (
        await write(
          a,
          prefix + connections + "/" + cId + "/v1/temporary/tasks",
          { engine: "codex" },
          "nested",
        )
      ).status,
    ).toBe(404);
    const denied = new WebSocket(
      a.replace("http:", "ws:") + prefix + connections + "/" + cId + "/v1/workbench/events",
      { origin: a },
    );
    await expect(once(denied, "open")).rejects.toThrow("404");
    const ws = await f.subscribe(a, prefix);
    const messages: string[] = [];
    ws.on("message", (data) => messages.push(Buffer.isBuffer(data) ? data.toString() : ""));
    await change(b, add("A", aLan));
    const access = await fetch(a + prefix + "/v1/access", {
      headers: { cookie: "codexly_session=ignored" },
    });
    expect(access.headers.has("set-cookie")).toBe(false);
    expect(await access.json()).toMatchObject({ mode: "lan", authenticated: true });
    const create = async (origin: string, base: string) => {
      const response = await write(
        origin,
        base + "/v1/temporary/tasks",
        { engine: "codex" },
        "same-task",
      );
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string; workspacePath: string } }).task;
    };
    // 固定回执键使两台主机产生相同的任务 ID，真实文件可验证写入归属。
    const ta = await create(a, "");
    const tb = await create(a, prefix);
    expect(tb.id).toBe(ta.id);
    expect(tb.workspacePath.startsWith(join(f.base, "b"))).toBe(true);
    await writeFile(join(ta.workspacePath, "example.txt"), "A");
    await writeFile(join(tb.workspacePath, "example.txt"), "B");
    const path = prefix + "/v1/temporary/files/text?taskId=" + tb.id;
    const fileResponse = await fetch(a + path + "&path=example.txt");
    const { content, version } = (await fileResponse.json()) as {
      content: string;
      version: string;
    };
    expect(content).toBe("B");
    const save = { path: "example.txt", expectedVersion: version, content: "updated" };
    expect((await write(a, path, save, "change")).status).toBe(200);
    expect((await write(a, path, save, "conflict")).status).toBe(409);
    expect(await readFile(join(tb.workspacePath, "example.txt"), "utf8")).toBe("updated");
    expect(await readFile(join(ta.workspacePath, "example.txt"), "utf8")).toBe("A");
    await expect.poll(() => messages.length).toBeGreaterThan(0);
    expect(messages.join("")).not.toMatch(/connections.changed|codexly_session/);
    const closed = once(ws, "close", { signal: AbortSignal.timeout(3000) });
    await change(a, { type: "enable", id, enabled: false });
    await closed;
    expect(await (await fetch(a + prefix + "/v1/projects")).json()).toMatchObject({
      code: "CONNECTION_DISABLED",
    });
    await change(a, { type: "enable", id, enabled: true });
    expect((await fetch(a + prefix + "/v1/projects")).status).toBe(200);
    await change(a, { type: "remove", id });
    expect((await fetch(a + prefix + "/v1/projects")).status).toBe(404);
    expect((await list(b)).data).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("保存顺序和身份，重启本机后会话仍可用，远端过期仅需重新配对该连接", async () => {
  const f = await fixture();
  try {
    const a = await f.start("a");
    const b = await f.start("b", lan);
    const other = await f.start("b", lan);
    const c = await f.start("c", { access: { pairingCode: code, sessionTtlMs: 1600 } });
    const initial = await change(a.origin, add("B", b.origin));
    const id = connectionId(initial);
    expect(
      await (await patch(a.origin, initial.revision, add("B2", other.origin))).json(),
    ).toMatchObject({ code: "CONNECTION_DUPLICATE" });
    await change(a.origin, { type: "edit", name: "B2", address: other.origin, id, code });
    const second = await change(a.origin, add("C", c.origin));
    const cId = connectionId(second, 1);
    const ws = await f.subscribe(a.origin, connections + "/" + cId);
    const timeout = once(ws, "close", { signal: AbortSignal.timeout(6000) });
    expect((await patch(a.origin, second.revision, { type: "order", ids: [id, id] })).status).toBe(
      400,
    );
    const ordered = await change(a.origin, { type: "order", ids: [cId, id] });
    expect(ordered.data.map((e) => e.name)).toEqual(["C", "B2"]);
    expect((await timeout)[0]).toBe(1008);
    const path = connections + "/" + cId + "/v1/projects";
    expect((await fetch(a.origin + path)).status).toBe(401);
    expect((await fetch(a.origin + connections + "/" + id + "/v1/projects")).status).toBe(200);
    await a.server.close();
    const { origin } = await f.start("a");
    expect(await list(origin)).toEqual(ordered);
    expect((await fetch(origin + connections + "/" + id + "/v1/projects")).status).toBe(200);
    await change(origin, { type: "edit", name: "new C", address: c.origin, id: cId, code });
    expect((await fetch(origin + path)).status).toBe(200);
    await c.server.close();
    expect((await fetch(origin + path)).status).toBe(502);
    expect((await fetch(origin + "/v1/projects")).status).toBe(200);
  } finally {
    await f.close();
  }
});
