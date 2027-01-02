import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { cliTestHome } from "./cli-test-home.js";
import { binary } from "./rust-web-server.js";

async function start(home: string, ...args: string[]) {
  const child = spawn(
    binary,
    ["--cli", process.execPath, process.version, "start", "--no-open", ...args],
    {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        CODEXLY_STARTUP_UPDATE_APPLIED: "1",
        CODEXLY_LAN_PASSWORD: undefined,
        CODEXLY_ALLOWED_HOSTS: undefined,
        CODEXLY_WORKSPACE: undefined,
        CODEXLY_PORT: undefined,
      },
    },
  );
  const exit = once(child, "exit");
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
  }
  const close = async () => {
    child.kill();
    await exit;
    return output;
  };
  try {
    const local = await vi.waitFor(
      () => {
        const url = /访问地址: (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
        if (!url) throw new Error(output);
        return url;
      },
      { timeout: 15000 },
    );
    const endpoint = local + "/v1/web-access";
    const read = async () => {
      const res = await fetch(endpoint);
      expect(res.status).toBe(200);
      return (await res.json()) as { revision: string; lanPort: number };
    };
    const patch = (change: object, headers: Record<string, string> = { origin: local }) =>
      fetch(endpoint, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(change),
      });
    return { local, close, read, patch };
  } catch (error) {
    await close();
    throw error;
  }
}

// 连接实际监听地址，保留反向代理传入的浏览器 Host。
function projectsStatus(base: string, host: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    httpGet(base + "/v1/projects", { headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
}

async function pair(lan: string, code: string) {
  const res = await fetch(lan + "/v1/access/pair", {
    method: "POST",
    headers: { origin: lan, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Pairing status " + String(res.status));
  return cookie;
}

it(
  "在本机启停 LAN、更新密钥和切换文件访问，配对与持久设置独立",
  { timeout: 45000 },
  async ({ onTestFinished }) => {
    const { home, root } = await cliTestHome("web-access-");
    const outside = join(root, "file.txt");
    await writeFile(outside, "outside");
    const data = join(home, ".codexly");
    const password = "Aa9" + randomUUID();
    const rotated = "Ab2" + randomUUID();
    const app = await start(home, "--port", "44171");
    onTestFinished(async () => {
      await app.close();
    });
    const { local, read, patch } = app;
    const initial = await read();
    expect(initial).toMatchObject({
      enabled: true,
      localUrl: local,
      lanPort: null,
      lanUrls: [],
      allowExternalFiles: false,
      passwordSet: false,
      persistent: true,
    });
    const revision = initial.revision;
    const change = { revision, lanEnabled: true, password };
    for (const headers of [
      {},
      { origin: local, "x-forwarded-for": "127.0.0.1" },
      { origin: "http://localhost:9123" },
    ]) {
      expect((await patch(change, headers)).status).toBe(403);
    }
    expect((await patch({ revision, lanEnabled: true })).status).toBe(400);
    expect((await patch({ ...change, password: "weak" })).status).toBe(400);
    expect((await patch({ ...change, enabled: true })).status).toBe(400);
    expect((await patch(change)).status).toBe(200);
    expect((await patch(change)).status).toBe(409);
    const active = await read();
    expect(active).toMatchObject({ passwordSet: true });
    expect(active.lanPort).toBeGreaterThan(0);
    const lan = "http://127.0.0.1:" + String(active.lanPort);
    const file = "/v1/temporary/files/text?path=" + encodeURIComponent(outside);
    expect((await fetch(local + file)).status).toBe(200);
    expect((await fetch(lan + file)).status).toBe(401);
    const cookie = await pair(lan, password);
    const get = (path: string) => fetch(lan + path, { headers: { cookie } });
    expect((await get("/v1/web-access")).status).toBe(404);
    expect((await get(file)).status).toBe(400);
    await writeFile(join(home, "private.txt"), "private");
    expect((await get("/v1/temporary/files/text?path=private.txt")).status).not.toBe(200);
    const browse = "/v1/host-files?kind=file&projectId=temporary&path=" + encodeURIComponent(root);
    const importHost = () =>
      fetch(lan + "/v1/temporary/attachments/file/host", {
        method: "POST",
        headers: {
          cookie,
          origin: lan,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ path: outside }),
      });
    expect((await get(browse)).status).toBe(400);
    expect((await importHost()).status).toBe(400);
    const results = await Promise.all(
      [true, false].map((allowExternalFiles) =>
        patch({ revision: active.revision, allowExternalFiles }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const update = async (values: object) => {
      const res = await patch({ revision: (await read()).revision, ...values });
      expect(res.status).toBe(200);
      return res.json();
    };
    await update({ allowExternalFiles: true });
    expect(await (await get(file)).json()).toMatchObject({ content: "outside" });
    expect((await get(browse)).status).toBe(200);
    expect((await importHost()).status).toBe(201);
    const saved = (await readdir(data)).find((name) => name.startsWith(".web-access-"));
    if (!saved) throw new Error("Missing saved settings");
    const path = join(data, saved);
    await rename(path, path + ".original");
    await mkdir(path);
    expect((await patch({ revision: (await read()).revision, lanEnabled: false })).status).toBe(
      503,
    );
    expect((await get(file)).status).toBe(200);
    await rm(path, { recursive: true });
    await rename(path + ".original", path);
    await update({ allowExternalFiles: false });
    expect((await get(file)).status).toBe(400);
    const socket = new WebSocket(lan.replace("http:", "ws:") + "/v1/workbench/events", {
      headers: { cookie, origin: lan },
    });
    onTestFinished(() => {
      socket.terminate();
    });
    await once(socket, "message");
    const closed = once(socket, "close");
    await update({ password: rotated });
    await closed;
    expect((await get(file)).status).toBe(401);
    await expect(pair(lan, password)).rejects.toThrow("403");
    const current = await pair(lan, rotated);
    await update({ lanEnabled: false });
    await expect(fetch(lan + "/v1/health")).rejects.toThrow();
    expect(await update({ lanEnabled: true })).toMatchObject({ lanPort: active.lanPort });
    expect((await fetch(lan + file, { headers: { cookie: current } })).status).toBe(401);
    const output = await app.close();
    const published = [output, await readFile(path, "utf8"), JSON.stringify(active)].join("");
    for (const secret of [password, rotated, cookie]) expect(published).not.toContain(secret);
    const restarted = await start(home, "--port", "44171");
    onTestFinished(async () => {
      await restarted.close();
    });
    const restored = await restarted.read();
    expect(restored).toMatchObject({
      lanPort: active.lanPort,
      passwordSet: true,
      allowExternalFiles: false,
    });
    await pair(lan, rotated);
  },
);

it("显式工作区与反向代理不能通过设置扩大授权", { timeout: 30000 }, async ({ onTestFinished }) => {
  const { home } = await cliTestHome("web-limited-");
  const app = await start(home, "--port", "44181", "--workspace", home);
  onTestFinished(async () => {
    await app.close();
  });
  const current = await app.read();
  expect(current).toMatchObject({ workspaceRestricted: true });
  expect((await app.patch({ revision: current.revision, allowExternalFiles: true })).status).toBe(
    403,
  );
  const proxy = await start(home, "--port", "44182", "--allowed-host", "codexly.example");
  onTestFinished(async () => {
    await proxy.close();
  });
  expect((await fetch(proxy.local + "/v1/web-access")).status).toBe(404);
  expect(await projectsStatus(proxy.local, "codexly.example")).toBe(200);
  expect(await projectsStatus(proxy.local, "other.codexly.example")).toBe(403);
});

it("LAN 接受新域名，WebSocket 仍要求配对和同源", async ({ onTestFinished }) => {
  const { home } = await cliTestHome("web-lan-host-");
  const code = "Aa9" + randomUUID();
  const app = await start(
    home,
    "--port",
    "44185",
    "--lan",
    "--lan-password",
    code,
    "--allowed-host",
    "previous.example",
  );
  onTestFinished(async () => {
    await app.close();
  });
  const lan = "http://127.0.0.1:" + String((await app.read()).lanPort);
  expect(await projectsStatus(app.local, "previous.example")).toBe(403);
  expect(await projectsStatus(lan, "new.example")).toBe(401);
  for (const host of ["*.example", "bad..example", "a@b", "code.example:", "code.example:65536"]) {
    expect(await projectsStatus(lan, host), host).toBe(403);
  }

  const host = "code.example:8443";
  const origin = "https://" + host;
  const connect = (headers: Record<string, string>) => {
    const socket = new WebSocket(lan.replace("http:", "ws:") + "/v1/workbench/events", {
      headers: { host, ...headers },
    });
    onTestFinished(() => {
      socket.terminate();
    });
    return socket;
  };
  await expect(once(connect({ origin }), "open")).rejects.toThrow("401");
  const cookie = await pair(lan, code);
  await expect(once(connect({ cookie }), "open")).rejects.toThrow("403");
  await expect(once(connect({ cookie, origin: "https://code.example" }), "open")).rejects.toThrow(
    "403",
  );
  await once(connect({ cookie, origin }), "message");
});

it(
  "本机和 LAN 端口双向避让，临时入口不覆盖已保存的授权",
  { timeout: 30000 },
  async ({ onTestFinished }) => {
    const { home } = await cliTestHome("web-instances-");
    const open = async (...args: string[]) => {
      const instance = await start(home, "--port", "44191", ...args);
      onTestFinished(async () => {
        await instance.close();
      });
      return instance;
    };
    const app = await open();
    const saved = {
      revision: (await app.read()).revision,
      password: "Aa9" + randomUUID(),
      allowExternalFiles: true,
    };
    expect((await app.patch(saved)).status).toBe(200);
    const explicit = await open("--lan");
    const active = await explicit.read();
    expect(active).toMatchObject({
      persistent: false,
      passwordSet: true,
      allowExternalFiles: false,
    });
    const lan = "http://127.0.0.1:" + String(active.lanPort);
    expect(lan).not.toBe(app.local);
    const fallback = await open();
    expect(fallback.local).not.toBe(lan);
    expect((await fetch(lan + "/v1/projects")).status).toBe(401);
    const current = await fallback.read();
    expect(current).toMatchObject({
      persistent: false,
      passwordSet: false,
      allowExternalFiles: false,
    });
    expect(
      (await fallback.patch({ revision: current.revision, password: "Az1" + randomUUID() })).status,
    ).toBe(200);
    expect((await explicit.patch({ revision: active.revision, lanEnabled: false })).status).toBe(
      200,
    );
    await app.close();
    const restored = await open();
    expect(await restored.read()).toMatchObject({
      persistent: true,
      passwordSet: true,
      allowExternalFiles: true,
      lanPort: null,
    });
  },
);
