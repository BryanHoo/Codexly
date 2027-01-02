import planSql from "../packages/protocol/src/acp-scheduled-plan-sql.json" with { type: "json" };
import stateSql from "../packages/protocol/src/acp-plan-state-sql.json" with { type: "json" };
import { registerFixtureAgents } from "./rust-web-server.js";
import { createAcpCapabilities } from "../packages/protocol/src/acp-capabilities.js";
import { fileURLToPath } from "node:url";
import type { AcpScheduledPlanDefinition } from "../packages/protocol/src/acp-scheduled-plan.js";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  truncate,
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import WebSocket from "ws";
import { legacyDatabase, readTask, seedProject } from "./sqlite-fixture.js";
import { binary, createRustWebServer } from "./rust-web-server.js";

test("大文件上传保留完整内容，重复登记和无效表单不残留副本", async () => {
  const root = await mkdtemp(join(tmpdir(), "multipart-"));
  const server = createRustWebServer({ staticRoot: join(root, "web") }, root);
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const prefix = origin + "/v1/temporary/attachments/";
    const bytes = new Uint8Array(2 * 1024 * 1024 + 17).fill(128);
    bytes[bytes.length - 1] = 42;
    const form = new FormData();
    form.set("attachment", new Blob([bytes]), "data.bin");
    const send = (kind: string) =>
      fetch(prefix + kind, {
        method: "POST",
        headers: { "idempotency-key": "binary-upload" },
        body: form,
      });
    const uploaded = await send("file");
    expect(uploaded.status).toBe(201);
    const { attachment } = (await uploaded.json()) as { attachment: { id: string; size: number } };
    expect(attachment.size).toBe(bytes.length);
    expect(
      Buffer.from(await (await fetch(prefix + attachment.id)).arrayBuffer()).equals(bytes),
    ).toBe(true);
    expect((await send("file")).status).toBe(201);
    expect((await send("text")).status).toBe(413);
    form.append("unexpected", "extra");
    expect((await send("file")).status).toBe(400);
    // 额外字段跨越多个网络分片时，也应收到 400，不能因提前关闭连接而丢失响应。
    form.append("second", new Blob([bytes.subarray(0, 1024 * 1024)]), "second.bin");
    expect((await send("file")).status).toBe(400);
    expect(await readdir(join(root, "attachments", "temporary"))).toHaveLength(1);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("LAN 超长有效期仍能配对并保留 Max-Age", async () => {
  const root = await mkdtemp(join(tmpdir(), "lan-ttl-"));
  const code = "ttl-pairing-code";
  const server = createRustWebServer(
    {
      staticRoot: join(root, "web"),
      access: { pairingCode: code, sessionTtlMs: Number.MAX_SAFE_INTEGER },
    },
    root,
  );
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(origin + "/v1/access/pair", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=9007199254741");
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP and WebSocket share pairing, revocation and SQLite state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-rust-"));
  const data = join(directory, "data");
  await mkdir(data);
  const store = legacyDatabase(join(data, "state-v2.sqlite3"));
  const code = "test-pairing-code";
  const server = createRustWebServer(
    { staticRoot: join(directory, "web"), access: { pairingCode: code } },
    data,
  );
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const post = (path: string, body: unknown, cookie = "", source = origin) =>
      fetch(origin + path, {
        method: "POST",
        headers: { "content-type": "application/json", origin: source, cookie },
        body: JSON.stringify(body),
      });
    const path = "/v1/saved-prompts";
    const prompt = { id: "web", name: "审查", content: "检查改动" };
    const save = { action: "save", prompt };
    expect((await post(path, save)).status).toBe(401);
    const pair = await post("/v1/access/pair", { code });
    const cookie = pair.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Missing session cookie");
    const project = seedProject(store, "项目", directory);
    const projects = await fetch(origin + "/v1/projects", { headers: { cookie } });
    expect(await projects.json()).toEqual({ data: [project], nextCursor: null });
    const base = "/v1/projects/" + project.id;
    const forkWithoutKey = await post(base + "/tasks/task-1/fork", {}, cookie);
    expect(forkWithoutKey.status).toBe(400);
    expect(await forkWithoutKey.json()).toMatchObject({ code: "INVALID_REQUEST" });
    const root = "?rootPath=" + encodeURIComponent(project.roots[0]?.path ?? "");
    const file = "/files/text" + root;
    const get = (url: string) => fetch(origin + base + url, { headers: { cookie } });
    await mkdir(join(directory, "example"));
    await writeFile(join(directory, "example", "readme.md"), "初始内容");
    const relative = "example/readme.md";
    // 用真实文件验证协商与解压后的内容，下载接口仍应返回原始字节。
    const large = "中文源码与 UTF-8\n".repeat(512);
    await writeFile(join(directory, "large.txt"), large);
    const requestFile = (kind: string, path: string, encoding: string) =>
      fetch(origin + base + "/files/" + kind + root + "&path=" + path, {
        headers: { cookie, "accept-encoding": encoding },
      });
    for (const [accept, expected] of [
      ["gzip, zstd", "zstd"],
      ["zstd;q=0, gzip", "gzip"],
      ["identity", null],
    ] as const) {
      const result = await requestFile("text", "large.txt", accept);
      expect(result.headers.get("content-encoding")).toBe(expected);
      expect(result.headers.get("vary")?.toLowerCase()).toContain("accept-encoding");
      expect(await result.json()).toMatchObject({ content: large });
    }
    const small = await requestFile("text", relative, "zstd");
    expect(small.headers.has("content-encoding")).toBe(false);
    expect(await small.json()).toMatchObject({ content: "初始内容" });
    const raw = await requestFile("download", "large.txt", "gzip, zstd");
    expect(raw.headers.has("content-encoding")).toBe(false);
    expect(await raw.text()).toBe(large);
    expect(await (await get("/files/tree" + root + "&path=example")).json()).toMatchObject({
      entries: [{ type: "file", path: relative }],
    });
    const search = "/files/search" + root + "&query=readme&sessionId=files-1";
    expect(await (await get(search)).json()).toEqual({
      data: [
        {
          name: "readme.md",
          path: relative,
          rootId: project.roots[0]?.id,
          rootPath: project.roots[0]?.path,
        },
      ],
    });
    expect((await get(search + "!")).status).toBe(400);
    const stopSearch = (body: object) =>
      fetch(origin + base + "/files/search/stop", {
        method: "POST",
        headers: {
          cookie,
          origin,
          "content-type": "application/json",
          "idempotency-key": "stop-search",
        },
        body: JSON.stringify(body),
      });
    const rootPath = project.roots[0]?.path;
    const cancel = await stopSearch({ sessionId: "files-1", rootPath });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({});
    const replay = await stopSearch({ rootPath, sessionId: "files-1" });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({});
    const conflict = await stopSearch({ rootPath, sessionId: "files-2" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const projectRoot = await realpath(directory);
    const absolute = join(projectRoot, relative);
    for (const path of [relative, absolute]) {
      const download = await get("/files/download" + root + "&path=" + encodeURIComponent(path));
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''readme.md");
      expect(await download.text()).toBe("初始内容");
    }
    expect(
      (
        await fetch(
          origin + base + "/files/download" + root + "&path=" + encodeURIComponent(absolute),
        )
      ).status,
    ).toBe(401);
    expect((await get("/files/download" + root + "&path=../outside")).status).toBe(400);
    await writeFile(join(directory, "sample.pdf"), "%PDF-12345");
    const pdf = origin + base + "/files/pdf" + root + "&path=sample.pdf";
    for (const [range, expected] of [
      ["bytes=1-3", "PDF"],
      ["bytes=-2", "45"],
      ["bytes=9-", "5"],
    ] as const) {
      const response = await fetch(pdf, { headers: { cookie, range } });
      expect(response.status).toBe(206);
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
      expect(await response.text()).toBe(expected);
    }
    expect((await fetch(pdf, { headers: { cookie, range: "bytes=10-" } })).status).toBe(416);
    expect((await get("/files/pdf" + root + "&path=" + relative)).status).toBe(404);
    await writeFile(join(directory, "test.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    const image = "/files/image" + root + "&path=test.png";
    const response = await get(image);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=60");
    const tag = response.headers.get("etag");
    expect(tag).toBeTruthy();
    expect(
      (
        await fetch(origin + base + image, {
          headers: { cookie, "if-none-match": "W/" + String(tag) },
        })
      ).status,
    ).toBe(304);
    await truncate(join(directory, "test.png"), 21 * 1024 * 1024);
    const largeImage = await fetch(origin + base + image, {
      headers: { cookie, range: "bytes=0-7" },
    });
    expect(largeImage.status).toBe(206);
    expect(largeImage.headers.get("content-range")).toBe("bytes 0-7/22020096");
    expect(Buffer.from(await largeImage.arrayBuffer()).toString("hex")).toBe("89504e470d0a1a0a");
    expect((await get("/files/image" + root + "&path=sample.pdf")).status).toBe(404);
    expect((await get("/open-capabilities")).status).toBe(200);
    const original = (await (await get(file + "&path=" + relative)).json()) as {
      version: string;
      revision: string;
    };
    expect(original).toMatchObject({ content: "初始内容" });
    // 聊天链接携带绝对路径，悬浮预览、点击打开和版本检查应指向同一份项目文件。
    const read = (kind: string, path: string) =>
      get("/files/" + kind + root + "&path=" + encodeURIComponent(path));
    expect(await (await read("source", absolute)).json()).toEqual({
      content: "初始内容",
      nextCursor: null,
      path: relative,
    });
    expect(await (await read("text", absolute)).json()).toEqual(original);
    expect(await (await read("text/revision", absolute)).json()).toEqual({
      revision: original.revision,
    });
    // macOS 的临时目录可能通过 /var 指向 /private/var，链接会保留原始根目录。
    const alias = new URLSearchParams({ rootPath: directory, path: join(directory, relative) });
    expect(await (await get("/files/source?" + alias.toString())).json()).toMatchObject({
      content: "初始内容",
      path: relative,
    });
    const saveText = (path: string, content: string, expectedVersion: string) =>
      post(base + file, { path, content, expectedVersion }, cookie);
    const savedFile = await saveText(relative, "新内容", original.version);
    expect(savedFile.status).toBe(200);
    const { version } = (await savedFile.json()) as { version: string };
    for (const path of [absolute, relative]) {
      expect((await saveText(path, "过期内容", original.version)).status).toBe(409);
      expect(await readFile(absolute, "utf8")).toBe("新内容");
    }
    expect((await saveText(absolute, "再次保存", version)).status).toBe(200);
    expect(await readFile(absolute, "utf8")).toBe("再次保存");
    expect((await read("source", "../outside")).status).toBe(400);
    expect(await (await read("source", await realpath(tmpdir()))).json()).toMatchObject({
      code: "PROJECT_PATH_OUTSIDE_WORKSPACE",
    });
    if (process.platform !== "win32") {
      await symlink(tmpdir(), join(directory, "link"));
      const linked = join(projectRoot, "link", relative);
      expect(await (await read("download", linked)).json()).toMatchObject({
        code: "PROJECT_PATH_SYMLINK",
      });
      expect(await (await saveText(linked, "拒绝写入", version)).json()).toMatchObject({
        code: "PROJECT_PATH_SYMLINK",
      });
      expect((await get("/files/tree" + root + "&path=link")).status).toBe(400);
      expect(
        await (await read("source", join(projectRoot, "link", relative))).json(),
      ).toMatchObject({
        code: "PROJECT_PATH_SYMLINK",
      });
    }
    expect(await (await get("/git/status" + root)).json()).toMatchObject({
      repositoryMode: "none",
      staged: [],
      unstaged: [],
    });
    const rename = (name: string) =>
      fetch(origin + "/v1/projects/" + project.id + "/rename", {
        method: "POST",
        headers: {
          "idempotency-key": "same-operation",
          cookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name }),
      });
    const retries = await Promise.all([rename("新名称"), rename("新名称")]);
    for (const res of retries)
      expect(await res.json()).toMatchObject({ project: { id: project.id, name: "新名称" } });
    expect((await rename("别的名称")).status).toBe(409);
    const temporary = await fetch(origin + "/v1/temporary/tasks", { headers: { cookie } });
    expect(await temporary.json()).toEqual({ data: [], nextCursor: null });
    const forged = await fetch(origin + "/v1/projects/temporary/tasks", { headers: { cookie } });
    expect(forged.status).toBe(404);
    const feed = new WebSocket(
      origin.replace("http:", "ws:") + "/v1/projects/" + project.id + "/events?afterSequence=0",
      { headers: { cookie, origin } },
    );
    try {
      const ready: unknown = (await once(feed, "message"))[0];
      expect(JSON.parse(String(ready))).toMatchObject({
        type: "connection.ready",
        latestSequence: 0,
        version: 3,
      });
    } finally {
      feed.terminate();
    }
    expect((await post(path, save, cookie, "https://other.invalid")).status).toBe(403);
    expect((await post(path, { action: "save" }, cookie)).status).toBe(400);
    expect(store.prepare("SELECT id,name,content FROM saved_prompts").all()).toEqual([]);
    const saved = await post(path, save, cookie);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(await saved.json()).toEqual([prompt]);
    expect(store.prepare("SELECT id,name,content FROM saved_prompts").all()).toEqual([prompt]);
    expect(
      (await post(path, { action: "save", prompt: { ...prompt, id: "second" } }, cookie)).status,
    ).toBe(409);
    store.prepare("DELETE FROM saved_prompts WHERE id=?").run(prompt.id);
    expect(
      await (await post(path, { action: "import", prompts: [prompt] }, cookie)).json(),
    ).toEqual([]);
    const removeProject = await fetch(origin + base + "/remove", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", "idempotency-key": "remove" },
      body: "{}",
    });
    expect(await removeProject.json()).toMatchObject({ status: "removed", projects: { data: [] } });
    expect((await get(file + "&path=" + relative)).status).toBe(404);
    expect(await readFile(join(directory, relative), "utf8")).toBe("再次保存");
    const socket = new WebSocket(origin.replace("http:", "ws:") + "/v1/workbench/events", {
      headers: { cookie, origin },
    });
    try {
      const message: unknown = (await once(socket, "message"))[0];
      expect(JSON.parse(String(message))).toEqual({ type: "workbench.ready" });
      const close = once(socket, "close");
      expect((await post("/v1/access/logout", {}, cookie)).status).toBe(200);
      expect((await close)[0]).toBe(1008);
      expect((await post(path, save, cookie)).status).toBe(401);
    } finally {
      socket.terminate();
    }
  } finally {
    await server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("两类事件连接只由 Pong 保活，失联后释放项目订阅", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-heartbeat-"));
  const server = createRustWebServer({ staticRoot: directory }, directory);
  const sockets: WebSocket[] = [];
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const connect = (path: string, autoPong: boolean) => {
      const socket = new WebSocket(origin.replace("http:", "ws:") + path, { origin, autoPong });
      sockets.push(socket);
      return socket;
    };
    const project = "/v1/temporary/events?afterSequence=0";
    const live = connect(project, true);
    const silent = [connect(project, false), connect("/v1/workbench/events", false)];
    const closed = silent.map((socket) => once(socket, "close"));
    const clients = async () => (await fetch(origin + "/v1/metrics/events")).json();
    await Promise.all(sockets.map((socket) => once(socket, "message")));
    expect(await clients()).toMatchObject({ projects: [{ activeClients: 2 }] });
    const signal = AbortSignal.timeout(35_000);
    await Promise.all(sockets.map((socket) => once(socket, "ping", { signal })));
    const next = once(live, "ping", { signal: AbortSignal.timeout(35_000) });
    // 普通消息不能代替 Pong，也不能重置心跳期限。
    for (const socket of silent) socket.send("still here");
    await Promise.all([next, ...closed]);
    expect(live.readyState).toBe(WebSocket.OPEN);
    expect(await clients()).toMatchObject({ projects: [{ activeClients: 1 }] });
  } finally {
    for (const socket of sockets) socket.terminate();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 75_000);

test.each(["local", "lan", "lan-enabled", "restricted", "proxy"])(
  "项目外文件访问遵守启动权限，文件改名后可定位原目录 (%s)",
  async (mode) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "codexly-reveal-")));
    const repo = join(home, "project");
    const folder = join(home, "Downloads");
    const file = join(folder, "生产 包.zip");
    const mac = process.platform === "darwin";
    const windows = process.platform === "win32";
    const manager = mac ? "finder" : windows ? "explorer" : "file-manager";
    const record = join(home, "arguments");
    const code = "test-pairing-code";
    const data = join(home, "data");
    await mkdir(data);
    const store = legacyDatabase(join(data, "state-v2.sqlite3"));
    const server = createRustWebServer(
      {
        staticRoot: join(home, "web"),
        standaloneCwd: home,
        ...(mode.startsWith("lan") && { access: { pairingCode: code } }),
        ...(mode === "lan-enabled" && { allowExternalFiles: true }),
        ...(mode === "restricted" && { workspaceRoots: [repo] }),
        ...(mode === "proxy" && { allowedHosts: ["proxy.example.com"] }),
      },
      data,
      {
        ...process.env,
        PATH: home + (windows ? ";" : ":") + (process.env["PATH"] ?? ""),
        RECORD: record,
      },
    );
    try {
      await mkdir(repo);
      await mkdir(folder);
      await writeFile(file, "zip");
      // 只替换系统启动器，验证真实 HTTP 请求最终交给文件管理器的参数。
      await writeFile(
        join(home, mac ? "open" : windows ? "explorer.cmd" : "xdg-open"),
        windows ? '@echo opened>"%~1\\opened"' : '#!/bin/sh\nprintf "%s\\n" "$@" > "$RECORD"\n',
        { mode: 0o755 },
      );
      const project = seedProject(store, "项目", repo);
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      const base = origin + "/v1/projects/" + project.id;
      const root = "?rootPath=" + encodeURIComponent(repo);
      let cookie = "";
      if (mode.startsWith("lan")) {
        const pair = await fetch(origin + "/v1/access/pair", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ code }),
        });
        cookie = pair.headers.get("set-cookie")?.split(";")[0] ?? "";
      }
      const open = (path: string, appId = manager) =>
        fetch(base + "/open" + root, {
          method: "POST",
          headers: {
            origin,
            cookie,
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({ appId, path }),
        });
      const text = join(folder, "notes.md");
      await writeFile(text, "初稿");
      const get = (kind: string, path: string) =>
        fetch(base + "/files/" + kind + root + "&path=" + encodeURIComponent(path), {
          headers: { cookie },
        });
      const save = (expectedVersion: string) =>
        fetch(base + "/files/text" + root, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ path: text, content: "定稿", expectedVersion }),
        });
      if (mode === "lan" || mode === "restricted" || mode === "proxy") {
        expect((await get("download", file)).status).toBe(400);
        expect((await get("text", text)).status).toBe(400);
        expect((await save("old")).status).toBe(400);
        expect(await readFile(text, "utf8")).toBe("初稿");
        const denied = await open(file);
        expect(denied.status).toBe(400);
        expect(await denied.json()).toEqual({
          code: "PROJECT_PATH_OUTSIDE_WORKSPACE",
          message: "Path outside the allowed workspace",
          retryable: false,
        });
        return;
      }
      expect(await (await get("download", file)).text()).toBe("zip");
      expect(await (await get("source", "../Downloads/notes.md")).json()).toMatchObject({
        content: "初稿",
      });
      const original = (await (await get("text", text)).json()) as {
        version: string;
        revision: string;
      };
      expect(original).toMatchObject({ content: "初稿", path: text });
      const standalone = await fetch(base + "/files/text?path=" + encodeURIComponent(text), {
        headers: { cookie },
      });
      expect(await standalone.json()).toEqual(original);
      expect(await (await get("text/revision", text)).json()).toEqual({
        revision: original.revision,
      });
      expect((await save(original.version)).status).toBe(200);
      await writeFile(text, "磁盘更新");
      expect((await save(original.version)).status).toBe(409);
      expect(await readFile(text, "utf8")).toBe("磁盘更新");
      expect((await get("download", join(data, "state-v2.sqlite3"))).status).toBe(400);
      if (!windows) {
        await symlink(folder, join(repo, "link"));
        expect(await (await get("download", "link/notes.md")).text()).toBe("磁盘更新");
      }
      const pdf = join(folder, "notes.pdf");
      const image = join(folder, "notes.png");
      await writeFile(pdf, "%PDF-12345");
      await writeFile(image, Buffer.from("89504e470d0a1a0a", "hex"));
      expect((await get("pdf", pdf)).status).toBe(200);
      expect((await get("image", image)).status).toBe(200);
      if (mode === "lan-enabled") {
        expect((await open(file)).status).toBe(400);
        expect(
          (await fetch(base + "/files/download" + root + "&path=" + encodeURIComponent(file)))
            .status,
        ).toBe(401);
        return;
      }
      const reveal = async (finderArgs: string, path = file, directory = folder) => {
        expect((await open(path)).status).toBe(200);
        if (windows) {
          // Explorer 启动后立即返回，等待替身在收到的目录中写入标记。
          const marker = join(directory, "opened");
          await expect.poll(() => readFile(marker, "utf8")).toContain("opened");
          await rm(marker);
        } else {
          expect(await readFile(record, "utf8")).toBe(mac ? finderArgs : directory + "\n");
        }
      };
      await reveal(`-R\n${file}\n`);
      if (!windows) expect((await open(file, "system-default")).status).toBe(200);
      // 文件管理器可定位已迁移目录的最近授权祖先，读取文件本身仍须存在。
      await reveal(`-a\nFinder\n${repo}\n`, "missing/file.zip", repo);
      expect(await (await open("missing/.git/HEAD")).json()).toMatchObject({
        code: "PROJECT_PATH_PROTECTED",
      });
      expect((await open("missing/../notes.md")).status).toBe(400);
      expect(await (await get("download", "missing/file.zip")).json()).toMatchObject({
        code: "PROJECT_FILE_NOT_FOUND",
      });
      expect(await (await open("file.zip", "unknown")).json()).toMatchObject({
        code: "FILE_OPEN_APPLICATION_UNAVAILABLE",
      });
      await rename(file, file + ".renamed");
      await reveal(`-a\nFinder\n${folder}\n`);
      expect(await (await open(join(home, ".git", "config"))).json()).toMatchObject({
        code: "PROJECT_PATH_PROTECTED",
      });
    } finally {
      await server.close();
      store.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("Rust file and Git writes use the registered directory and reject stale snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexly-workspace-"));
  const repo = join(root, "repository");
  const server = createRustWebServer(
    { staticRoot: join(root, "web"), workspaceRoots: [repo] },
    root,
  );
  try {
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Codexly test");
    git("config", "core.hooksPath", join(root, "empty-hooks"));
    git("commit", "--allow-empty", "--no-gpg-sign", "-qm", "initial");
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const base = origin + "/v1/temporary";
    const write = (path: string, data: object, key = crypto.randomUUID()) =>
      fetch(base + path, {
        method: "POST",
        headers: { origin, "idempotency-key": key, "content-type": "application/json" },
        body: JSON.stringify(data),
      });
    const status = async () =>
      (await (await fetch(base + "/git/status")).json()) as { snapshot: string };
    const initial = await status();
    const key = crypto.randomUUID();
    const input = { type: "file", name: "new.txt", parentPath: null };
    for (const reply of await Promise.all([
      write("/files/create", input, key),
      write("/files/create", input, key),
    ])) {
      expect(await reply.json()).toMatchObject({ path: "new.txt" });
    }
    expect((await write("/files/create", input)).status).toBe(409);
    expect((await write("/files/delete", { path: "../state.sqlite3" })).status).toBe(400);
    expect(
      (await write("/git/branches", { branch: "topic", expectedSnapshot: initial.snapshot }))
        .status,
    ).toBe(409);
    const rename = await write("/files/rename", { path: "new.txt", name: "notes.txt" });
    expect(await rename.json()).toMatchObject({ path: "notes.txt" });
    expect((await write("/files/delete", { path: "notes.txt" })).status).toBe(200);
    const branch = await write("/git/branches", {
      branch: "topic",
      expectedSnapshot: (await status()).snapshot,
    });
    expect(await branch.json()).toMatchObject({ branch: "topic" });
    await writeFile(join(repo, "a.txt"), "first");
    // 超过 1 MiB 的真实路径清单也应到达快照校验，不能被公共写入层拒绝或产生提交。
    const stale = await write("/git/commits", {
      action: "commit",
      message: "stale",
      paths: Array.from(
        { length: 12_000 },
        (_, index) => "src/" + "a".repeat(80) + String(index) + ".ts",
      ),
      expectedSnapshot: initial.snapshot,
    });
    expect(stale.status, await stale.text()).toBe(409);
    expect(git("log", "-1", "--format=%s")).toBe("initial");
    const commit = await write("/git/commits", {
      action: "commit",
      message: "test commit",
      paths: ["a.txt"],
      expectedSnapshot: (await status()).snapshot,
    });
    expect(commit.status, await commit.text()).toBe(201);
    expect(git("log", "-1", "--format=%s")).toBe("test commit");
    await writeFile(join(repo, "a.txt"), "uncommitted");
    const stats = { additions: 1, removals: 1 };
    expect(await (await fetch(base + "/git/status?includeDiff=true")).json()).toMatchObject({
      unstaged: [{ path: "a.txt", stats }],
    });
    const page = await fetch(base + "/git/status?paged=true");
    expect(await page.json()).toMatchObject({
      snapshot: (await status()).snapshot,
      stats,
      totalChanges: 1,
      unstaged: [{ path: "a.txt", diff: "", stats }],
    });
    const preview = await fetch(base + "/git/status?diffPath=a.txt&diffStaged=false");
    const file = (await preview.json()) as { unstaged: { path: string; diff: string }[] };
    expect(file.unstaged[0]?.path).toBe("a.txt");
    expect(file.unstaged[0]?.diff).toContain("+uncommitted");
    expect((await fetch(base + "/git/status?diffPath=../a.txt&diffStaged=true")).status).toBe(400);
    expect((await fetch(base + "/git/status?diffPath=a.txt")).status).toBe(400);
    const discard = await write("/git/discard", {
      paths: ["a.txt"],
      expectedSnapshot: (await status()).snapshot,
    });
    expect(discard.status, await discard.text()).toBe(200);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("first");
    expect(
      (await write("/git/branch", { branch: "main", expectedSnapshot: (await status()).snapshot }))
        .status,
    ).toBe(200);
    expect(git("branch", "--show-current")).toBe("main");

    // 一次填充隔离仓库的索引，制造超过一页的真实变更。后续页必须显式声明读取的是清单。
    const blob = git("rev-parse", "topic:a.txt");
    const paths = Array.from({ length: 1_001 }, (_, index) => "page-" + String(index) + ".txt\n");
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      input: paths.map((path) => "100644 " + blob + "\t" + path).join(""),
    });
    execFileSync("git", ["update-index", "--skip-worktree", "--stdin"], {
      cwd: repo,
      input: paths.join(""),
    });
    const readPage = async (cursor = "") =>
      (await (
        await fetch(
          base + "/git/status?paged=true" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
        )
      ).json()) as {
        snapshot: string;
        nextCursor?: string | null;
        totalChanges: number;
        staged: { path: string }[];
        unstaged: { path: string }[];
      };
    const firstPage = await readPage();
    expect(firstPage.nextCursor).toBeTruthy();
    const lastPage = await readPage(firstPage.nextCursor ?? "");
    expect(lastPage.snapshot).toBe(firstPage.snapshot);
    expect(lastPage.nextCursor ?? null).toBeNull();
    const pages = [firstPage, lastPage];
    expect(pages.flatMap((page) => [...page.staged, ...page.unstaged])).toHaveLength(
      firstPage.totalChanges,
    );
    expect(new Set(pages.flatMap((page) => page.staged.map((change) => change.path))).size).toBe(
      1_001,
    );
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("合并旧计划目录，同名计划与重名运行保留独立历史并核对双修订", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-rust-plans-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const app = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  const sockets: WebSocket[] = [];
  try {
    const definition = JSON.parse(
      await readFile(
        new URL("../tests/fixtures/acp-scheduled-plan-definition.json", import.meta.url),
        "utf8",
      ),
    ) as AcpScheduledPlanDefinition;
    // 冻结一条已领取但尚未完成的旧计划，由 Rust 启动恢复并回填索引。
    store.exec(planSql.schema + stateSql.schema);
    const insert = store.prepare(planSql.insert);
    insert.run("web", "test", JSON.stringify(definition));
    const previous = { ...definition, name: "旧桌面计划", enabled: true };
    insert.run("desktop", "test", JSON.stringify(previous));
    store.exec("INSERT INTO acp_plan_state VALUES('desktop','test',1,NULL,2)");
    store.prepare(stateSql.claimInsert).run("recover", 11, "desktop", "test");
    insert.run("web", "unavailable", JSON.stringify({ ...definition, enabled: true }));
    store.exec("INSERT INTO acp_plan_state VALUES('web','unavailable',1,NULL,2)");
    store.prepare(stateSql.claimInsert).run("recover", 10, "web", "unavailable");
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const url = origin + "/v1/acp/plans";
    await expect
      .poll(
        () =>
          store
            .prepare("SELECT status FROM acp_plan_runs WHERE source='web' AND run_id='recover'")
            .get()?.["status"],
      )
      .toBe("failed");
    const recovered = await fetch(url + "/unavailable/history");
    expect(await recovered.text()).not.toContain('"definition":');
    const all = (await (await fetch(url)).json()) as {
      data: { name: string; scheduleId: string }[];
    };
    expect(all.data).toHaveLength(3);
    const migrated = all.data.find((row) => row.name === previous.name)?.scheduleId;
    expect(migrated).toBeTruthy();
    expect(migrated).not.toBe("test");
    const old = url + "/" + encodeURIComponent(String(migrated));
    await expect
      .poll(async () => (await fetch(old + "/history")).json())
      .toMatchObject({
        data: [{ status: "failed", claimedAt: 11 }],
      });
    expect(await (await fetch(url + "?limit=1")).json()).toMatchObject({
      data: [all.data[0]],
      nextCursor: all.data[0]?.scheduleId,
    });
    for (const query of ["limit=0", "limit=101", "limit=01", "limit=false"])
      expect((await fetch(url + "?" + query)).status).toBe(400);
    expect((await fetch(url + "/missing/history")).status).toBe(404);
    expect((await fetch(url + "/test/history")).headers.get("cache-control")).toBe("no-store");
    expect((await fetch(url + "?source=desktop")).status).toBe(400);
    expect(await (await fetch(url + "/test")).json()).toMatchObject({ definition });
    expect(await (await fetch(url + "/test/history")).json()).toEqual({ projectId: "p", data: [] });
    const messages: string[][] = [[], []];
    for (const frames of messages) {
      const socket = new WebSocket(url.replace("http:", "ws:") + "/events", { origin });
      sockets.push(socket);
      socket.on("message", (data: Buffer) => frames.push(data.toString("utf8")));
    }
    await expect.poll(() => messages.map((frames) => frames.length)).toEqual([1, 1]);
    const save = () =>
      fetch(url + "/draft", {
        method: "PUT",
        headers: { "content-type": "application/json", "idempotency-key": "save-draft" },
        body: JSON.stringify({
          definition: { ...definition, projectId: "temporary" },
          resources: [],
          expectedRevision: 0,
          expectedStateRevision: 0,
        }),
      });
    for (const response of await Promise.all([save(), save()])) expect(response.status).toBe(200);
    await expect.poll(() => messages.map((frames) => frames.length)).toEqual([2, 2]);
    const remove = (expectedRevision: number) =>
      fetch(url + "/test", {
        method: "DELETE",
        headers: {
          origin,
          "content-type": "application/json",
          "idempotency-key": "remove-" + String(expectedRevision),
        },
        body: JSON.stringify({ expectedRevision }),
      });
    expect((await remove(2)).status).toBe(409);

    expect(await (await remove(1)).json()).toEqual({ deleted: true });
    await expect.poll(() => messages.map((frames) => frames.length)).toEqual([3, 3]);
    expect(new Set(messages.flat())).toEqual(new Set(['{"type":"acp-plans.changed"}']));
    expect((await fetch(url + "/test")).status).toBe(404);
    expect(await (await fetch(old)).json()).toMatchObject({ definition: previous });
    for (const socket of sockets) socket.terminate();
    await app.close();
    const next = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(await (await fetch(old.replace(origin, next))).json()).toMatchObject({
      definition: previous,
      scheduleId: migrated,
    });
    expect(store.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function webRouteContract() {
  const inventory = await readFile(
    new URL("../docs/internals/rust-backend-inventory.md", import.meta.url),
    "utf8",
  );
  const historical = JSON.parse(
    await readFile(new URL("../tests/fixtures/web-route-contract.json", import.meta.url), "utf8"),
  ) as { registered: string[]; disabledInAcp: string[] };
  // 清单只列一次共用路径。按作用域展开，不能把仅项目可用的接口映射到临时目录。
  const routes = (section: string) => {
    const block = inventory.split(section)[1]?.split("```text")[1]?.split("```")[0];
    if (!block) throw new Error(section);
    return block
      .trim()
      .split(/\r?\n/u)
      .map((line) => {
        const [method, path] = line.split(/\s+/u);
        if (!method || !path) throw new Error(line);
        return method + " " + path.replace(/\{\w+\}/gu, ":id");
      });
  };
  const shared = routes("### 项目和临时工作区共用");
  const registered = [
    ...routes("### 其余"),
    ...shared.flatMap((route) =>
      ["/v1/projects/:id", "/v1/temporary"].map((scope) => route.replace(" /", " " + scope + "/")),
    ),
  ];
  const disabledInAcp = routes("### 旧版关闭");
  const normalize = (route: string) => route.replace(/:\w+/gu, ":id");
  expect(shared).toHaveLength(84);
  expect(new Set(registered).size).toBe(260);
  expect(registered).toEqual(expect.arrayContaining(historical.registered.map(normalize)));
  expect(disabledInAcp).toEqual(historical.disabledInAcp);
  return { registered, disabledInAcp };
}

test("Rust HTTP 入口保留已迁移的方法与路径", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-route-contract-"));
  const server = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const routes = await webRouteContract();
    // 只发送 OPTIONS，不对用户目录执行写入或启动 Agent。业务语义另由集成测试验证。
    const missing: string[] = [];
    for (const route of routes.registered) {
      const [method, path] = route.split(" ");
      if (!method || !path) throw new Error(route);
      const response = await fetch(origin + path.replace(/:[a-zA-Z]+/gu, "sample"), {
        method: "OPTIONS",
      });
      await response.body?.cancel();
      if (!response.headers.get("allow")?.split(/,\s*/u).includes(method)) missing.push(route);
    }
    expect(missing).toEqual([]);
    // 旧计划会绕过 ACP 双修订和资源校验。ACP 启动时保留旧数据，但不公开旧执行入口。
    for (const route of routes.disabledInAcp) {
      const [method, path] = route.split(" ");
      if (!method || !path) throw new Error(route);
      expect(
        (await fetch(origin + path.replace(":taskId", "legacy"), { method })).status,
        route,
      ).toBe(404);
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("桌面项目草稿由后台导入一次，保留未保存编辑、时间和附件归属", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-legacy-drafts-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const app = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  try {
    const project = seedProject(store, "项目", directory);
    const file = join(directory, "attachments", project.id, "file.txt");
    await mkdir(join(directory, "attachments", project.id), { recursive: true });
    await writeFile(file, "abc");
    const attachment = {
      id: file,
      kind: "text",
      mediaType: "text/plain",
      name: "file.txt",
      size: 3,
    };
    const id = "old";
    const entry = { id, createdAt: 12, updatedAt: 34 };
    const content = [{ type: "text", text: "未保存的编辑" }];
    const workingDraft = {
      content,
      attachments: [{ ...attachment, attachment, source: "host", previewUrl: file }],
    };
    const old = JSON.stringify({
      version: 1,
      preferences: {
        [`codeagent:project-drafts:v1:${project.id}`]: JSON.stringify({
          drafts: [entry, { ...entry, id: "unsafe" }],
        }),
        [`codeagent:project-draft:v1:${project.id}:${id}`]: JSON.stringify({
          ...entry,
          draft: { content: [], attachments: [] },
          workingDraft,
        }),
        [`codeagent:project-draft:v1:${project.id}:unsafe`]: JSON.stringify({
          ...entry,
          id: "unsafe",
          draft: { content, attachments: [{ ...attachment, id: join(directory, "app.json") }] },
        }),
      },
    });
    await writeFile(join(directory, "app.json"), old);
    const listen = async () =>
      (await app.listen({ host: "127.0.0.1", port: 0 })) + "/v1/projects/" + project.id;
    let url = await listen();
    const list = async () =>
      (await (await fetch(url + "/todos")).json()) as {
        data: { draft: { attachments: { id: string }[] } }[];
      };
    const initial = await list();
    expect(initial).toMatchObject({
      data: [
        { ...entry, version: 1, draft: { content, attachments: [{ name: "file.txt", size: 3 }] } },
      ],
    });
    expect(JSON.stringify(initial)).not.toContain(directory);
    const token = initial.data[0]?.draft.attachments[0]?.id ?? "";
    expect(await (await fetch(url + "/attachments/" + token)).text()).toBe("abc");
    await app.close();
    url = await listen();
    expect(await list()).toEqual(initial);
    const removed = await fetch(url + "/todos/" + id, {
      method: "DELETE",
      headers: { "idempotency-key": crypto.randomUUID(), "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: 1 }),
    });
    expect(removed.ok).toBe(true);
    await app.close();
    url = await listen();
    expect(await list()).toEqual({ data: [] });
    expect((await fetch(url + "/attachments/" + token)).status).toBe(404);
    expect(await readFile(join(directory, "app.json"), "utf8")).toBe(old);
    expect(await readFile(file, "utf8")).toBe("abc");
  } finally {
    await app.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("待办导入去重、并发更新、变更通知与项目附件归属", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-rust-todos-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const app = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  let socket: WebSocket | undefined;
  try {
    const project = seedProject(store, "项目", directory);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const prefix = origin + "/v1/projects/" + project.id;
    const url = prefix + "/todos";
    const write = (
      method: string,
      path: string,
      payload: unknown,
      key: string = crypto.randomUUID(),
    ) =>
      fetch(url + path, {
        method,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(payload),
      });
    const draft = { content: [{ type: "text", text: "原始内容" }], attachments: [] };
    socket = new WebSocket(origin.replace("http:", "ws:") + "/v1/workbench/events", { origin });
    await once(socket, "message");
    const event = once(socket, "message");
    expect((await write("POST", "/legacy/import", draft)).status).toBe(200);
    expect(JSON.parse(String((await event)[0]))).toEqual({
      type: "project-todos.changed",
      projectId: project.id,
    });
    const edits = await Promise.all(
      ["新版 A", "新版 B"].map((text) =>
        write("PUT", "/legacy", {
          expectedVersion: 1,
          draft: { ...draft, content: [{ type: "text", text }] },
        }),
      ),
    );
    expect(edits.map((response) => response.status).sort()).toEqual([200, 409]);
    const replay = await write("POST", "/legacy/import", draft);
    const imported = (await replay.json()) as { todo: { draft: { content: { text: string }[] } } };
    expect(imported).toMatchObject({ todo: { id: "legacy", version: 2 } });
    expect(imported.todo.draft.content[0]?.text).toMatch(/^新版/);
    expect((await write("DELETE", "/legacy", { expectedVersion: 1 })).status).toBe(409);
    expect((await write("DELETE", "/legacy", { expectedVersion: 2 })).status).toBe(200);
    expect(await (await fetch(url)).json()).toEqual({ data: [] });
    const form = new FormData();
    form.set("attachment", new Blob(["abc"], { type: "text/plain" }), "input.txt");
    const uploaded = await fetch(prefix + "/attachments/text", {
      method: "POST",
      body: form,
      headers: { "idempotency-key": "upload" },
    });
    const { attachment } = (await uploaded.json()) as { attachment: { id: string } };
    // 超过旧待办门槛的附件仍须逐个校验项目归属。
    const attachments = [attachment];
    for (let i = 1; i < 33; i++) {
      const body = new FormData();
      body.set("attachment", new Blob(["abc"], { type: "text/plain" }), String(i) + ".txt");
      const next = await fetch(prefix + "/attachments/text", {
        method: "POST",
        body,
        headers: { "idempotency-key": "upload-" + String(i) },
      });
      attachments.push(((await next.json()) as { attachment: { id: string } }).attachment);
    }
    const save = { ...draft, attachments };
    const result = await write("POST", "", save, "create");
    expect(result.status).toBe(201);
    expect(await (await write("POST", "", save, "create")).json()).toEqual(await result.json());
    expect(
      (await write("POST", "", { ...draft, attachments: [{ ...attachment, id: "missing" }] }))
        .status,
    ).toBe(404);
    expect(
      (await write("POST", "", { ...draft, attachments: [{ ...attachment, name: "fake.txt" }] }))
        .status,
    ).toBe(400);
    expect(
      JSON.parse(
        String(
          store
            .prepare(
              "SELECT record_json FROM project_todos WHERE project_id=? ORDER BY updated_at DESC,id LIMIT 1",
            )
            .get(project.id)?.["record_json"],
        ),
      ),
    ).toMatchObject({ draft: save });
    const legacy = {
      id: "previous",
      name: "input.txt",
      kind: "text" as const,
      size: 3,
      mediaType: "text/plain" as const,
    };
    const old = {
      id: "old",
      projectId: project.id,
      createdAt: 1000,
      updatedAt: 1000,
      version: 1,
      draft: { content: [{ type: "text" as const, text: "旧版" }], attachments: [legacy] },
    };
    store
      .prepare(
        "INSERT INTO project_todos(project_id,id,version,updated_at,record_json) VALUES(?,?,?,?,?)",
      )
      .run(project.id, old.id, old.version, old.updatedAt, JSON.stringify(old));
    store
      .prepare(
        "INSERT INTO project_todo_attachments(project_id,todo_id,attachment_id,metadata,content) VALUES(?,?,?,?,?)",
      )
      .run(project.id, old.id, legacy.id, JSON.stringify(legacy), Buffer.from("abc"));
    const getLegacy = () => fetch(prefix + "/attachments/previous");
    expect(await (await getLegacy()).text()).toBe("abc");
    expect((await write("PUT", "/old", { expectedVersion: 1, draft: old.draft })).status).toBe(200);
    expect((await write("DELETE", "/old", { expectedVersion: 2 })).status).toBe(200);
    expect((await getLegacy()).status).toBe(404);
  } finally {
    socket?.terminate();
    await app.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Rust 计划暂存资源、校验版本、手动触发并在重启后恢复到期计划", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-plan-run-"));
  const data = join(directory, "state");
  await mkdir(data);
  registerFixtureAgents(data);
  const store = legacyDatabase(join(data, "state-v2.sqlite3"));
  const start = (workspaceRoots: string[] = [directory]) =>
    createRustWebServer({ staticRoot: join(directory, "web"), workspaceRoots }, data, process.env);
  const otherRoot = join(directory, "restricted");
  await mkdir(otherRoot);
  const restricted = createRustWebServer(
    { staticRoot: join(directory, "web"), workspaceRoots: [otherRoot] },
    data,
    process.env,
  );
  let app = start();
  try {
    // 受限入口先唤醒后台。后续计划只能按创建时已授权的目录投递。
    const restrictedOrigin = await restricted.listen({ host: "127.0.0.1", port: 0 });
    const project = seedProject(store, "项目", directory);
    let origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const plan = "/v1/acp/plans/manual";
    const send = (
      path: string,
      body: unknown,
      method = "POST",
      key: string = crypto.randomUUID(),
    ) =>
      fetch(origin + path, {
        method,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    const schedule = { type: "once", atUnixMs: Date.now() + 3600000 };
    const legacy = "/v1/scheduled-tasks";
    expect((await fetch(origin + legacy + "/test/acp-config")).status).toBe(404);
    expect((await send(legacy + "/test/acp-config", {}, "PUT")).status).toBe(404);
    expect(
      (await send(legacy + "/preview", { schedule: { ...schedule, source: "desktop" } })).status,
    ).toBe(400);
    expect(await (await send("/v1/scheduled-tasks/preview", { schedule })).json()).toEqual({
      dates: [schedule.atUnixMs],
    });
    const folder = join(directory, "host");
    await mkdir(folder);
    const hostFile = join(folder, "host.bin");
    await writeFile(hostFile, "file content");
    const browse = await fetch(
      origin + "/v1/host-files?kind=file&path=" + encodeURIComponent(folder),
    );
    expect(await browse.json()).toMatchObject({ entries: [{ name: "host.bin", type: "file" }] });
    expect(
      (await fetch(origin + "/v1/host-files?kind=file&path=" + encodeURIComponent(tmpdir())))
        .status,
    ).toBe(400);
    const importUrl = "/v1/projects/" + project.id + "/attachments/";
    // 即使后台目录在授权根下，也不能把内部连接身份或应用状态导入为用户附件。
    const internal = join(data, "private-state.txt");
    await writeFile(internal, "internal-only");
    expect((await send(importUrl + "file/host", { path: internal })).status).toBe(400);
    expect((await send(importUrl + "directory/host", { path: data })).status).toBe(400);
    expect((await send(importUrl + "file/host", { path: hostFile })).status).toBe(201);
    const imported = await send(importUrl + "directory/host", { path: folder });
    expect(imported.status).toBe(201);
    const reference = (await imported.json()) as { attachment: { id: string } };
    const download = await fetch(origin + importUrl + reference.attachment.id);
    expect(download.status).toBe(404);
    expect(await download.text()).not.toContain(folder);
    expect((await send(importUrl + "directory/host", { path: tmpdir() })).status).toBe(400);
    const form = new FormData();
    form.set("attachment", new Blob(["hello"], { type: "text/plain" }), "input.txt");
    const upload = await fetch(origin + "/v1/projects/" + project.id + "/attachments/text", {
      method: "POST",
      body: form,
      headers: { "idempotency-key": "upload" },
    });
    const { attachment } = (await upload.json()) as { attachment: { id: string } };
    const stage = () =>
      send(
        plan + "/resources",
        {
          projectId: project.id,
          uploadId: attachment.id,
        },
        "POST",
        "same-resource",
      );
    const staged = await stage();
    expect(staged.status).toBe(200);
    const resource = (await staged.json()) as { token: string; attachment: { id: string } };
    expect(await (await stage()).json()).toEqual(resource);
    const definition = {
      projectId: project.id,
      name: "test",
      enabled: true,
      engine: "codex",
      values: {},
      schedule,
      prompt: {
        type: "prompt",
        text: "review",
        skills: [],
        attachments: [{ id: resource.attachment.id }],
      },
    };
    const save = {
      definition,
      resources: [resource.token],
      expectedRevision: 0,
      expectedStateRevision: 0,
    };
    for (const payload of [
      { ...save, source: "desktop" },
      { ...save, cwd: "/injected" },
      { ...save, nextRunAt: 1 },
      { ...save, definition: { ...definition, enabled: "false" } },
      { ...save, definition: { ...definition, turnOptions: {} } },
    ]) {
      expect((await send(plan, payload, "PUT")).status).toBe(400);
    }
    const saved: unknown = await (await send(plan, save, "PUT", "save")).json();
    expect(await (await send(plan, save, "PUT", "save")).json()).toEqual(saved);
    expect(saved).toMatchObject({
      revision: 1,
      state: { revision: 1, nextRunAt: schedule.atUnixMs },
    });
    expect((await send(plan, save, "PUT")).status).toBe(409);
    expect(await (await fetch(origin + plan)).json()).toEqual(saved);
    const run = { expectedRevision: 1, expectedStateRevision: 1, runId: "first" };
    const unrestricted = origin;
    origin = restrictedOrigin;
    expect(await (await fetch(origin + "/v1/acp/plans")).json()).toMatchObject({ data: [] });
    expect((await fetch(origin + plan)).status).toBe(400);
    expect((await fetch(origin + plan + "/history")).status).toBe(400);
    expect((await send(plan + "/run", run)).status).toBe(400);
    expect((await send(plan, { expectedRevision: 1 }, "DELETE")).status).toBe(400);
    expect(
      (
        await send(
          plan + "-denied",
          {
            ...save,
            resources: [],
            definition: {
              ...definition,
              enabled: false,
              prompt: { ...definition.prompt, attachments: [] },
            },
          },
          "PUT",
        )
      ).status,
    ).toBe(400);
    origin = unrestricted;
    const temporaryPlan = plan + "-temporary";
    expect(
      (
        await send(
          temporaryPlan,
          {
            ...save,
            resources: [],
            definition: {
              ...definition,
              projectId: "temporary",
              prompt: { ...definition.prompt, attachments: [] },
            },
          },
          "PUT",
        )
      ).status,
    ).toBe(200);
    expect((await fetch(restrictedOrigin + temporaryPlan)).status).toBe(400);
    expect((await send(temporaryPlan + "/run", { ...run, runId: "temporary" })).status).toBe(200);
    const latest = async () =>
      (await (await fetch(origin + temporaryPlan + "/history")).json()) as {
        data: { taskId: string; status: string }[];
      };
    await expect.poll(latest, { timeout: 6000 }).toMatchObject({ data: [{ status: "started" }] });
    const [first] = (await latest()).data;
    expect(first && readTask(store, first.taskId)).toMatchObject({
      cwd: await realpath(directory),
    });
    await restricted.disconnect();
    for (const response of await Promise.all(
      [1, 2].map(() => send(plan + "/run", run, "POST", "run")),
    ))
      expect(await response.json()).toEqual({ runId: "first" });
    const history = async () => (await fetch(origin + plan + "/history")).json();
    await expect.poll(history, { timeout: 6000 }).toMatchObject({
      data: [{ runId: "first", status: "started", taskId: expect.any(String) as unknown }],
    });
    await app.close();
    // 模拟服务停止期间到期的独立计划，定义的日历与持久化游标必须一致。
    const due = Date.now() - 1000;
    store.prepare(planSql.insert).run(
      "web",
      "due",
      JSON.stringify({
        ...definition,
        engine: "codex",
        schedule: { type: "once", atUnixMs: due },
        prompt: { ...definition.prompt, type: "prompt", attachments: [] },
      }),
    );
    store.prepare(stateSql.armInsert).run(due, "web", "due", 1);
    app = start([]);
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    await expect
      .poll(async () => (await fetch(origin + "/v1/acp/plans/due/history")).json(), {
        timeout: 6000,
      })
      .toMatchObject({ data: [{ status: "started" }] });
    expect(await history()).toMatchObject({ data: [{ runId: "first", status: "started" }] });
    // 无目录参数的客户端重启后台后，显式绑定仍生效，不能把计划挪到后台默认临时目录。
    const restored = (await (await fetch(origin + temporaryPlan)).json()) as {
      state: { revision: number };
    };
    expect(
      (
        await send(temporaryPlan + "/run", {
          ...run,
          expectedStateRevision: restored.state.revision,
          runId: "after-restart",
        })
      ).status,
    ).toBe(200);
    await expect
      .poll(latest, { timeout: 6000 })
      .toMatchObject({ data: [{ status: "started" }, { status: "started" }] });
    for (const item of (await latest()).data) {
      expect(readTask(store, item.taskId)).toMatchObject({ cwd: await realpath(directory) });
    }
    expect((await send(temporaryPlan, { expectedRevision: 1 }, "DELETE")).status).toBe(200);
    expect(
      store
        .prepare("SELECT root FROM acp_plan_workspaces WHERE schedule_id=?")
        .get("manual-temporary"),
    ).toBeUndefined();
  } finally {
    await Promise.all([app.close(), restricted.close()]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20000);

test("跨项目已完成任务按时间排序，翻页只查询仍有数据的项目", async () => {
  const directory = await mkdtemp(join(tmpdir(), "completed-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const server = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  try {
    const register = async (name: string) => {
      const path = join(directory, name);
      await mkdir(path);
      return seedProject(store, name, path).id;
    };
    const a = await register("one"),
      b = await register("two");
    for (let index = 0; index < 8; index++) {
      store
        .prepare("INSERT INTO managed_tasks VALUES(?,?,'ACP',?,'codex',NULL,?,0,0,'idle')")
        .run(
          "t" + String(index),
          index === 7 ? null : index === 6 ? b : a,
          directory,
          1000 + index,
        );
    }
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const query = (body: unknown) =>
      fetch(origin + "/v1/tasks/completed/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const projectIds = [a, b];
    for (const body of [
      { projectIds: [a, a] },
      { projectIds, cursor: { other: "next" } },
      { projectIds, cursor: { [a]: "bad", [b]: null } },
    ])
      expect((await query(body)).status).toBe(400);
    expect((await query({ projectIds: ["missing"] })).status).toBe(404);
    expect(await (await query({ projectIds: ["temporary", b] })).json()).toMatchObject({
      data: [
        { id: "t7", projectId: "temporary" },
        { id: "t6", projectId: b },
      ],
      nextCursor: null,
    });
    const page = (await (await query({ projectIds })).json()) as {
      data: { id: string }[];
      nextCursor: Record<string, string | null>;
    };
    expect(page.data.map((t) => t.id)).toEqual(["t6", "t5", "t4", "t3", "t2", "t1"]);
    expect(page.nextCursor[b]).toBeNull();
    expect(await (await query({ projectIds, cursor: page.nextCursor })).json()).toMatchObject({
      data: [{ id: "t0" }],
      nextCursor: null,
    });
  } finally {
    await server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("诊断令牌绑定会话且只能领取一次，更新拒绝非法版本", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-operations-"));
  const code = "private-pairing-code";
  const server = createRustWebServer(
    { staticRoot: directory, access: { pairingCode: code } },
    directory,
  );
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const send = (url: string, cookie = "", body?: unknown, key?: string) =>
      fetch(origin + "/v1/" + url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin,
          cookie,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify(body),
      });
    const pair = async () =>
      (await send("access/pair", "", { code })).headers.get("set-cookie")?.split(";")[0] ?? "";
    const cookie = await pair();
    const other = await pair();
    expect((await send("diagnostics")).status).toBe(401);
    expect(await (await send("capabilities", cookie)).json()).toEqual(
      createAcpCapabilities("codex"),
    );
    const snapshot = await send("diagnostics", cookie);
    expect(snapshot.headers.get("cache-control")).toBe("no-store");
    const data = (await snapshot.json()) as { logs: string[] };
    expect(data).toMatchObject({
      version: 1,
      runtime: { nodeVersion: process.version, arch: process.arch, platform: process.platform },
    });
    expect(data.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(data)).not.toContain(code);
    expect(JSON.stringify(data)).not.toContain(cookie);
    expect(await (await send("metrics/events", cookie)).json()).toMatchObject({
      version: 1,
      projects: [],
    });
    const archive = () => send("diagnostics/archive", cookie, { application: '{"private":true}' });
    expect(
      (await send("diagnostics/archive", cookie, { application: "", path: "secret" })).status,
    ).toBe(400);
    const { downloadId, fileName } = (await (await archive()).json()) as {
      downloadId: string;
      fileName: string;
    };
    expect((await archive()).ok).toBe(true);
    expect((await archive()).status).toBe(429);
    const download = "diagnostics/downloads/" + downloadId;
    expect((await send(download, other)).status).toBe(404);
    const result = await send(download, cookie);
    expect(result.headers.get("content-disposition")).toContain(fileName);
    const content = Buffer.from(await result.arrayBuffer());
    expect(content.subarray(0, 2).toString()).toBe("PK");
    expect(content.includes('{"private":true}')).toBe(true);
    expect(content.includes("manifest.json")).toBe(true);
    expect((await send(download, cookie)).status).toBe(404);
    expect(await (await send("app-update/progress", cookie)).json()).toEqual({ progress: null });
    expect((await send("app-info?refresh=bad", cookie)).status).toBe(400);
    const invalid = { version: "1.4.0-beta.01" };
    expect((await send("app-update", cookie, invalid)).status).toBe(400);
    expect((await send("app-update", cookie, invalid, "invalid")).status).toBe(400);
    expect(await (await send("app-update/progress", cookie)).json()).toEqual({ progress: null });
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("LAN 未配对时拒绝所有受保护的方法，已配对仍须验证来源和幂等键", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-lan-contract-"));
  const code = "test-access";
  const server = createRustWebServer(
    { staticRoot: join(directory, "web"), access: { pairingCode: code } },
    directory,
  );
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const { registered } = await webRouteContract();
    const publicRoutes = new Set(["GET /v1/health", "GET /v1/access", "POST /v1/access/pair"]);
    for (const route of registered) {
      if (publicRoutes.has(route)) continue;
      const [method, path] = route.split(" ");
      if (!method || !path) throw new Error(route);
      const res = await fetch(origin + path.replace(/:[a-zA-Z]+/gu, "sample"), { method });
      expect(res.status, route).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ code: "ACCESS_DENIED" });
    }
    const pair = await fetch(origin + "/v1/access/pair", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const cookie = pair.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("missing cookie");
    const request = (path: string, method: string, body?: object, key?: string, source = origin) =>
      fetch(origin + "/v1/" + path, {
        method,
        headers: {
          cookie,
          origin: source,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify(body),
      });
    expect(
      (await request("provider-connection/logout", "POST", {}, "logout", "https://example.org"))
        .status,
    ).toBe(403);
    expect((await request("provider-connection/logout", "POST", {})).status).toBe(400);
    expect(
      (await request("provider-connection/custom", "PUT", { baseUrl: "" }, "custom")).status,
    ).toBe(400);
    expect(
      (
        await request(
          "provider-connection/official-login/cancel",
          "POST",
          { loginId: "" },
          "cancel",
        )
      ).status,
    ).toBe(400);
    expect((await request("provider-connection", "GET")).status).toBe(502);
    expect((await request("engines/unknown", "GET")).status).toBe(400);
    expect(
      (await request("engines/acp-fixture/connection", "DELETE", undefined, "delete")).status,
    ).toBe(503);
    const result = await request("history/compress", "POST", {}, "compress");
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ code: "PROVIDER_ERROR", retryable: true });
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("批量轮询项目与临时目录时不启动 ACP 进程", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-poll-"));
  registerFixtureAgents(directory);
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const control = join(directory, "launches");
  const server = createRustWebServer({ staticRoot: join(directory, "web") }, directory, {
    ...process.env,
    CODEXLY_FIXTURE_CONTROL: directory,
  });
  try {
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const scopes = ["temporary"];
    for (let i = 0; i < 16; i++) {
      const name = "project-" + String(i);
      const path = join(directory, name);
      await mkdir(path);
      const project = seedProject(store, name, path);
      scopes.push("projects/" + project.id);
    }
    for (const scope of scopes) {
      const res = await fetch(origin + "/v1/" + scope + "/tasks?limit=25");
      expect(await res.json()).toEqual({ data: [], nextCursor: null });
    }
    await expect(readFile(control)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("另一端接入不能解除项目删除保护，持锁宿主退出时恢复中断任务", async () => {
  const directory = await mkdtemp(join(tmpdir(), "project-removal-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const options = { staticRoot: join(directory, "web") };
  const owner = createRustWebServer(options, directory);
  const peer = createRustWebServer(options, directory);
  const listen = { host: "127.0.0.1", port: 0 };
  try {
    const project = seedProject(store, "project", directory);
    const remove = (origin: string) =>
      fetch(origin + "/v1/projects/" + project.id + "/remove", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "remove" },
        body: "{}",
      });
    const ownerOrigin = await owner.listen(listen);
    expect((await fetch(ownerOrigin + "/v1/acp/registry/progress")).status).toBe(200);
    store
      .prepare("INSERT INTO managed_tasks VALUES('task',?, ?,?,'codex','session',?,0,0,'active')")
      .run(project.id, "ACP", directory, 1000);
    const blocked = await remove(await peer.listen(listen));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "TASK_RUNNING", retryable: false });
    await peer.close();
    await owner.close();
    // 在下一任持锁进程启动前检查，避免接管时的恢复掩盖退出遗漏。
    expect(readTask(store, "task")).toMatchObject({
      status: "idle",
      sessionId: "session",
      updatedAt: 1000,
    });
    // 模拟进程异常终止遗留的状态，接管时仍需兜底恢复。
    store.exec("UPDATE managed_tasks SET status='active' WHERE id='task'");
    const origin = await owner.listen(listen);
    expect(await (await remove(origin)).json()).toMatchObject({ status: "removed" });
    expect(readTask(store, "task")).toBeUndefined();
  } finally {
    await Promise.all([owner.close(), peer.close()]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("两个入口复用同一个后台，另一端提交后只广播目录标识", async () => {
  const directory = await mkdtemp(join(tmpdir(), "catalog-sync-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const project = seedProject(store, "private-name", directory);
  store.close();
  const first = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  const second = createRustWebServer({ staticRoot: join(directory, "web") }, directory);
  let socket: WebSocket | undefined;
  try {
    const [reader, writer] = await Promise.all(
      [first, second].map((app) => app.listen({ host: "127.0.0.1", port: 0 })),
    );
    if (!reader || !writer) throw new Error("missing origin");
    socket = new WebSocket(reader.replace("http:", "ws:") + "/v1/workbench/events", {
      origin: reader,
    });
    await once(socket, "message");
    const changed = once(socket, "message", { signal: AbortSignal.timeout(5000) });
    const rename = await fetch(writer + "/v1/projects/" + project.id + "/rename", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "rename" },
      body: JSON.stringify({ name: "new-private-name" }),
    });
    expect(rename.status).toBe(200);
    const frame: unknown = (await changed)[0];
    expect(JSON.parse(String(frame))).toEqual({
      type: "catalog.changed",
      projects: true,
      tasks: [],
      queues: [],
      reset: false,
      preferences: false,
    });
    expect(await (await fetch(reader + "/v1/projects")).json()).toMatchObject({
      data: [{ name: "new-private-name" }],
    });
  } finally {
    socket?.terminate();
    await Promise.all([first.close(), second.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("宿主明确拒绝允许原键重试，不确定结果跨重启禁止再次发送", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retry-"));
  const host = join(directory, "host.mjs");
  await writeFile(
    host,
    `
 import {createInterface} from "node:readline";
 import {appendFileSync,existsSync} from "node:fs";
 for await (const line of createInterface({input:process.stdin})){
 const {id,params}=JSON.parse(line);
 const log=new URL("./calls",import.meta.url);
 const first=!existsSync(log);
 appendFileSync(log,params.idempotencyKey+"\\n");
 console.log(JSON.stringify({id,...(params.idempotencyKey==="model"?{error:"ACP_MODEL_UNAVAILABLE"}:first?{error:"CODEX_HOME_MISSING"}:params.idempotencyKey==="unknown"?{error:"ACP_HOST_REQUEST_FAILED"}:{result:{id:"accepted",status:"completed"}})}));
 }`,
  );
  const start = () =>
    createRustWebServer(
      { staticRoot: join(directory, "web"), standaloneCwd: directory },
      directory,
      process.env,
      host,
    );
  let app = start();
  try {
    let origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const upload = async (text: string) => {
      const form = new FormData();
      form.set("attachment", new Blob([text]), "input.txt");
      return fetch(origin + "/v1/temporary/attachments/text", {
        method: "POST",
        headers: { "idempotency-key": "input" },
        body: form,
      });
    };
    const { attachment } = (await (await upload("abc")).json()) as { attachment: { id: string } };
    expect((await upload("abc")).status).toBe(201);
    expect((await upload("changed")).status).toBe(409);
    const copies = () => readdir(join(directory, "attachments", "temporary"));
    expect(await copies()).toHaveLength(1);
    const read = () => fetch(origin + "/v1/temporary/attachments/" + attachment.id);
    const submit = (key: string, recoveryKey?: string) =>
      fetch(origin + "/v1/temporary/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({
          type: "acp-prompt",
          engine: "codex",
          initialConfig: recoveryKey ? { enabled: true } : null,
          recoveryKey,
          input: {
            type: "prompt",
            text: "hello",
            attachments: key === "safe" ? [{ id: attachment.id }] : [],
            skills: [],
          },
        }),
      });
    const refused = await submit("safe");
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({
      code: "PROVIDER_ERROR",
      message: "CODEX_HOME_MISSING",
      retryable: false,
    });
    expect(await (await read()).text()).toBe("abc");
    const accepted = await submit("safe");
    expect(accepted.status).toBe(201);
    expect((await read()).status).toBe(404);
    const turn = { id: "accepted", status: "completed" };
    expect(await accepted.json()).toMatchObject({ turn });
    expect((await submit("unknown")).status).toBe(502);
    expect((await submit("model")).status).toBe(409);
    await app.close();
    app = start();
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    await expect.poll(copies).toHaveLength(0);
    const replay = await submit("safe");
    expect(replay.status).toBe(201);
    expect(await replay.json()).toMatchObject({ turn });
    const recovered = await submit("fixed", "model");
    expect(recovered.status).toBe(201);
    const { taskId } = (await recovered.json()) as { taskId: string };
    expect(taskId).toBeTruthy();
    expect(await (await submit("fixed", "model")).json()).toMatchObject({ taskId });
    expect((await submit("model")).status).toBe(409);
    expect((await submit("competing", "model")).status).toBe(409);
    expect((await submit("invalid", "unknown")).status).toBe(409);
    const uncertain = await submit("unknown");
    expect(uncertain.status).toBe(409);
    expect(await uncertain.json()).toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
    expect(await readFile(join(directory, "calls"), "utf8")).toBe(
      "safe\nsafe\nunknown\nmodel\nfixed\n",
    );
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("异步回答明确未投递后可改答，结果未知时仍禁止重复投递", async () => {
  const directory = await mkdtemp(join(tmpdir(), "questions-"));
  const host = join(directory, "host.mjs");
  await writeFile(
    host,
    `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = data => console.log(JSON.stringify({ id, ...data }));
      if (method === "task.read") {
        if (params.summary === false) {
          send({snapshotProjectId:"temporary", result:{
            id:params.taskId,projectId:"temporary",title:"test",engine:"codex",status:"idle",updatedAt:"now",
            turns:[{id:params.cursor?"old":"new",items:[{id:"item",text:"你好 🐈"}]}],
            turnsNextCursor:params.cursor?null:"older"
          }});
          continue;
        }
        const items = ["A", "B"].map(title => ({
          type: "message", role: "assistant", questions: [{ title, options: null }]
        }));
        send({ snapshotProjectId: "temporary", result: { turns: [{ id: "r", status: "running", items }] } });
      } else if (method === "attachment.export") {
        send({ error: "ACP_HOST_REQUEST_FAILED" });
      } else if (method === "turn.steer") {
        const answer = params.input.text.split("\\n").at(-1);
        appendFileSync(new URL("./calls", import.meta.url), answer + "\\n");
        if (answer === "reject") send({ error: "ACP_HOST_PROMPT_NOT_SUBMITTED" });
        else if (answer === "unknown") send({ error: "ACP_HOST_REQUEST_FAILED" });
        else send({ result: { status: "accepted" } });
      } else send({ result: { id: "r", status: "running" } });
    }`,
  );
  const app = createRustWebServer({ staticRoot: directory }, directory, process.env, host);
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const post = (url: string, body: object) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify(body),
      });
    const created = await post(origin + "/v1/temporary/submissions", {
      type: "acp-prompt",
      input: { type: "prompt", text: "hello", attachments: [], skills: [] },
    });
    const { taskId } = (await created.json()) as { taskId: string };
    const taskUrl = origin + "/v1/temporary/tasks/" + taskId;
    expect((await fetch(taskUrl + "/attachments/unavailable")).status).toBe(502);
    const download = await fetch(taskUrl + "?export=conversation");
    expect(download.status).toBe(200);
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(await download.json()).toMatchObject({
      format: "codexly-conversation",
      version: 1,
      task: { id: taskId, projectId: "temporary" },
      turns: [{ id: "old" }, { id: "new", items: [{ text: "你好 🐈" }] }],
    });
    const url = taskUrl + "/async-questions";
    const list = async () =>
      (await (await fetch(url)).json()) as { data: { id: string; status: string }[] };
    const { data } = await list();
    const answer = (index: number, text: string) =>
      post(url + "/" + String(data[index]?.id) + "/answer", { answers: [text] });
    expect((await answer(0, "reject")).status).toBe(502);
    expect((await list()).data[0]?.status).toBe("pending");
    expect((await answer(0, "changed")).status).toBe(200);
    expect((await answer(0, "changed")).status).toBe(200);
    for (let i = 0; i < 2; i++)
      expect(await (await answer(1, "unknown")).json()).toMatchObject({
        code: "SUBMISSION_OUTCOME_UNKNOWN",
      });
    expect((await list()).data).toMatchObject([{ status: "answering" }]);
    expect(await readFile(join(directory, "calls"), "utf8")).toBe("reject\nchanged\nunknown\n");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("引导回执跨重启保留，只有确认未投递才允许原键重试", async () => {
  const directory = await mkdtemp(join(tmpdir(), "steer-"));
  const host = join(directory, "host.mjs");
  await writeFile(
    host,
    `
    import { createInterface } from "node:readline";
    import { appendFileSync, existsSync } from "node:fs";
    const log = new URL("./calls", import.meta.url);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = data => console.log(JSON.stringify({ id, ...data }));
      if (method === "task.read") {
        send({ snapshotProjectId: "temporary", result: {
          acpSession: { canSteer: true }, turns: [{ id: "turn", status: "running" }]
        }});
      } else if (method === "turn.steer") {
        const first = !existsSync(log);
        appendFileSync(log, params.idempotencyKey + "\\n");
        if (first) send({ error: "ACP_HOST_PROMPT_NOT_SUBMITTED" });
        else if (params.idempotencyKey === "unknown") send({ error: "SUBMISSION_OUTCOME_UNKNOWN" });
        else setTimeout(() => send({ result: { status: "accepted", taskId: params.taskId, turnId: params.turnId } }), 250);
      } else send({ result: { id: "turn", status: "running" } });
    }`,
  );
  const start = (allowExternalFiles = false) =>
    createRustWebServer(
      { staticRoot: directory, allowExternalFiles },
      directory,
      process.env,
      host,
    );
  let app = start();
  const peer = start(true);
  try {
    let origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const post = (path: string, key: string, body: object, base = origin) =>
      fetch(base + "/v1/temporary" + path, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    const input = { type: "prompt", text: "hello", attachments: [], skills: [] };
    const prompt = { type: "acp-prompt", input };
    const lookup = (body = prompt) => post("/submissions/receipt", "start", body);
    expect((await lookup()).status).toBe(404);
    const created = await post("/submissions", "start", prompt);
    const { taskId } = (await created.json()) as { taskId: string };
    expect((await lookup({ ...prompt, input: { ...input, text: "改过的内容" } })).status).toBe(409);
    const steer = (key: string, turn = "turn", text = "hello", base = origin) =>
      post(
        "/tasks/" + taskId + "/turns/" + turn + "/steer",
        key,
        {
          taskId,
          input: { ...input, text },
        },
        base,
      );
    expect((await steer("safe")).status).toBe(502);
    const remote = await peer.listen({ host: "127.0.0.1", port: 0 });
    const receipt = { status: "accepted", taskId, turnId: "turn" };
    for (const result of await Promise.all([
      steer("safe"),
      steer("safe", "turn", "hello", remote),
    ])) {
      expect(result.status).toBe(202);
      expect(await result.json()).toEqual(receipt);
    }
    await peer.disconnect();
    expect((await steer("unknown")).status).toBe(409);
    expect((await steer("unknown")).status).toBe(409);
    await app.close();
    app = start();
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(await (await lookup()).json()).toMatchObject({
      taskId,
      createdTask: { id: taskId },
      turn: { id: "turn" },
    });
    expect(await (await steer("safe")).json()).toEqual(receipt);
    expect(await (await steer("unknown")).json()).toMatchObject({
      code: "SUBMISSION_OUTCOME_UNKNOWN",
    });
    expect(await readFile(join(directory, "calls"), "utf8")).toBe("safe\nsafe\nunknown\n");
    expect((await steer("safe", "other")).status).toBe(409);
    expect((await steer("unknown", "turn", "changed")).status).toBe(409);
  } finally {
    await Promise.all([app.close(), peer.disconnect()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("共享后台只向当前工作区提供可见项目的事件指标和诊断", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codexly-metrics-")));
  const allowed = join(directory, "allowed");
  const hidden = join(directory, "hidden");
  await Promise.all([mkdir(allowed), mkdir(hidden)]);
  const db = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const own = seedProject(db, "可见", allowed);
  const privateProject = seedProject(db, "不可见", hidden);
  const host = join(directory, "host.mjs");
  await writeFile(
    host,
    `
    import {createInterface} from "node:readline";
    for await (const line of createInterface({input:process.stdin})) {
      const {id}=JSON.parse(line);
      const event={type:"provider.error",taskId:"task-private",turnId:"turn-private",provider:"codex",payload:{code:"UNAVAILABLE",willRetry:false}};
      for (const projectId of ["temporary","${own.id}","${privateProject.id}"]) console.log(JSON.stringify({projectId,event}));
      console.log(JSON.stringify({id,result:{engine:"codex"}}));
    }
  `,
  );
  const start = (workspaceRoots: string[]) =>
    createRustWebServer(
      { staticRoot: join(directory, "web"), workspaceRoots },
      directory,
      process.env,
      host,
    );
  const owner = start([]),
    limited = start([allowed]);
  let socket: WebSocket | undefined;
  try {
    const full = await owner.listen({ host: "127.0.0.1", port: 0 });
    const restricted = await limited.listen({ host: "127.0.0.1", port: 0 });
    socket = new WebSocket(
      restricted.replace("http:", "ws:") + "/v1/projects/" + own.id + "/events?afterSequence=0",
      { origin: restricted },
    );
    await once(socket, "message", { signal: AbortSignal.timeout(3000) });
    expect((await fetch(full + "/v1/acp/agents/codex")).ok).toBe(true);
    const metrics = async (origin: string) =>
      (await fetch(origin + "/v1/metrics/events")).json() as Promise<{
        projects: { projectId: string }[];
      }>;
    expect((await metrics(full)).projects.map((item) => item.projectId).sort()).toEqual(
      [own.id, privateProject.id, "temporary"].sort(),
    );
    expect(await metrics(restricted)).toMatchObject({
      projects: [{ projectId: own.id, activeClients: 1, providerEventsReceived: 1 }],
    });
    const snapshot = await (await fetch(full + "/v1/diagnostics")).text();
    expect(snapshot).toContain("agent_provider_error");
    expect(snapshot).toContain("projectRef");
    expect(snapshot).not.toContain(privateProject.id);
    expect(snapshot).not.toContain("task-private");
    expect(snapshot).not.toContain("turn-private");
    const scoped = await (await fetch(restricted + "/v1/diagnostics")).text();
    expect(scoped).not.toContain("agent_provider_error");
    expect(scoped).toContain("/v1/projects/{id}/events");
    expect(snapshot).not.toContain("/v1/projects/{id}/events");
  } finally {
    socket?.terminate();
    await Promise.all([owner.close(), limited.close()]);
    db.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test("多端复用同一事件序列，先启动的客户端退出不重启宿主", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-ipc-"));
  const host = join(directory, "host.mjs");
  await writeFile(
    host,
    `
    import {createInterface} from "node:readline";
    import {appendFileSync} from "node:fs";
    appendFileSync(new URL("./launches",import.meta.url),"started\\n");
    const send=value=>console.log(JSON.stringify(value));
    for await (const line of createInterface({input:process.stdin})){
      const {id,params}=JSON.parse(line);
      const emit=delta=>send({projectId:"temporary",event:{type:"message.delta",taskId:"t",turnId:"turn",itemId:"item",provider:"codex",payload:{delta}}});
      if(params.engine==="codex"){
        emit("第一");
        send({id,snapshotProjectId:"temporary",result:{pid:process.pid,turns:[]}});
        emit("第二");
      }else if(params.engine==="acp-waiting" || params.engine==="acp-answered"){
        const items=[{id:"q",type:"message",role:"assistant",questions:[{title:"范围",options:[]}]}];
        if(params.engine==="acp-answered")items.push({id:"answer",type:"message",role:"user",text:"范围\\n当前文件"});
        send({id,snapshotProjectId:"temporary",result:{id:"t",title:"重连",status:"running",pendingRequests:[],turns:[{id:"turn",status:"running",items}]}});
      }else if(params.engine==="acp-idle"){
        send({id,snapshotProjectId:"temporary",result:{id:"t",title:"重连",status:"idle",pendingRequests:[],turns:[]}});
      }else if(params.engine==="acp-notifications"){
        const event=(type,payload)=>send({projectId:"temporary",event:{type,taskId:"t",turnId:"turn",provider:"codex",payload}});
        event("provider.error",{message:"稍后重试",willRetry:true});
        event("provider.error",{message:"网络失败",willRetry:false});
        event("turn.completed",{turn:{id:"turn",status:"failed"}});
        send({id,result:{pid:process.pid,engine:params.engine}});
      }else send({id,result:{pid:process.pid,engine:params.engine}});
    }
  `,
  );
  const start = () =>
    createRustWebServer({ staticRoot: join(directory, "web") }, directory, process.env, host);
  const owner = start(),
    peer = start();
  const sockets: WebSocket[] = [];
  try {
    const options = { host: "127.0.0.1", port: 0 };
    const a = await owner.listen(options),
      b = await peer.listen(options);
    const watch = async (origin: string, extra = "") => {
      const socket = new WebSocket(
        origin.replace("http:", "ws:") + "/v1/temporary/events?afterSequence=0" + extra,
        { origin },
      );
      sockets.push(socket);
      interface Frame {
        type: string;
        events?: unknown[];
      }
      const frames: Frame[] = [];
      socket.on("message", (data: unknown) => frames.push(JSON.parse(String(data)) as Frame));
      await once(socket, "message", { signal: AbortSignal.timeout(3000) });
      return frames;
    };
    const local = await watch(a),
      remote = await watch(b);
    expect(remote[0]).toEqual(local[0]);
    const inspect = async (origin: string, engine: string) => {
      const res = await fetch(origin + "/v1/acp/agents/" + engine);
      expect(res.status).toBe(200);
      return res.json() as Promise<{
        pid: number;
        engine: string;
        snapshot: { pid: number };
        checkpoint: { sequence: number };
      }>;
    };
    expect((await fetch(a + "/v1/acp/agents/unsupported")).status).toBe(400);
    const [first, snapshot, other] = await Promise.all([
      inspect(a, "acp-antigravity-acp"),
      inspect(b, "codex"),
      inspect(b, "acp-other"),
    ]);
    expect(first.engine).toBe("acp-antigravity-acp");
    expect(other).toEqual({ engine: "acp-other", pid: first.pid });
    expect(snapshot.snapshot.pid).toBe(first.pid);
    expect(snapshot.checkpoint.sequence).toBe(1);
    const expected = [
      { sequence: 1, payload: { delta: "第一" } },
      { sequence: 2, payload: { delta: "第二" } },
    ];
    // 实时投递的分帧取决于读取时机，重连时已保留的两条事件应在同一批补发。
    for (const frames of [local, remote]) {
      await expect
        .poll(() => frames.flatMap((frame) => frame.events ?? []))
        .toMatchObject(expected);
    }
    const replay = await watch(a);
    await expect.poll(() => replay[1]).toMatchObject({ type: "events.batch", events: expected });
    expect(await readFile(join(directory, "launches"), "utf8")).toBe("started\n");
    // 重连时只有任务快照，未必能取回旧事件。另一端必须看到恢复后的待回答状态和后续回复。
    const activitySocket = new WebSocket(b.replace("http:", "ws:") + "/v1/workbench/events", {
      origin: b,
    });
    sockets.push(activitySocket);
    const changes: string[] = [];
    activitySocket.on("message", (data: unknown) =>
      changes.push((JSON.parse(String(data)) as { type: string }).type),
    );
    await once(activitySocket, "message", { signal: AbortSignal.timeout(3000) });
    const activity = async () => (await fetch(b + "/v1/tasks/activity")).json();
    await inspect(a, "acp-waiting");
    expect(await activity()).toMatchObject({
      data: [{ taskId: "t", taskName: "重连", status: "waiting", requiresApproval: false }],
    });
    await expect.poll(() => changes).toEqual(["workbench.ready", "task-activity.changed"]);
    await inspect(b, "acp-waiting");
    await inspect(a, "acp-answered");
    expect(await activity()).toMatchObject({ data: [{ taskId: "t", status: "running" }] });
    await expect
      .poll(() => changes)
      .toEqual(["workbench.ready", "task-activity.changed", "task-activity.changed"]);
    const acknowledge = async (version: number) =>
      (
        await fetch(a + "/v1/tasks/activity/acknowledge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId: "temporary", taskId: "t", version }),
        })
      ).json();
    const finish = async () => {
      await inspect(a, "acp-idle");
      const page = (await activity()) as { data: [{ version: number }] };
      expect(page).toMatchObject({ data: [{ status: "completed", checkpoint: { sequence: 2 } }] });
      expect(Number.isSafeInteger(page.data[0].version)).toBe(true);
      return page.data[0].version;
    };
    const oldVersion = await finish();
    await inspect(b, "acp-answered");
    const currentVersion = await finish();
    expect(await acknowledge(oldVersion)).toEqual({ acknowledged: false });
    expect(await activity()).toMatchObject({ data: [{ version: currentVersion }] });
    expect(await acknowledge(currentVersion)).toEqual({ acknowledged: true });
    await expect
      .poll(() => changes.filter((type) => type === "task-activity.changed").length)
      .toBe(6);
    expect(await activity()).toEqual({ data: [] });
    sockets[0]?.terminate();
    sockets[2]?.terminate();
    await owner.disconnect();
    expect((await inspect(b, "acp-antigravity-acp")).pid).toBe(first.pid);
    expect(await readFile(join(directory, "launches"), "utf8")).toBe("started\n");
    expect(await (await fetch(b + "/v1/metrics/events")).json()).toMatchObject({
      projects: [
        {
          projectId: "temporary",
          providerEventsReceived: 2,
          publishedEvents: 2,
          retainedEvents: 2,
          retentionEvictions: 0,
        },
      ],
    });
    const liveNotices = await watch(b, "&notifications=1");
    await inspect(b, "acp-notifications");
    const replayNotices = await watch(b, "&notifications=1");
    for (const frames of [liveNotices, replayNotices, remote]) {
      const received = () => frames.flatMap((frame) => frame.events ?? []);
      await expect.poll(() => received().length).toBe(5);
      const events = received() as { notification?: { kind: string } }[];
      expect(events.flatMap((event) => event.notification ?? [])).toEqual(
        frames === remote ? [] : [{ kind: "failedWithMessage", message: "网络失败" }],
      );
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await Promise.all([owner.close(), peer.close()]);
    await rm(directory, { force: true, recursive: true });
  }
});

test("更新命令的读取端提前关闭时正常退出", async () => {
  const child = spawn(binary, ["--apply-update", binary, process.execPath, "invalid"]);
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  child.stdout.destroy();
  expect((await closed)[0], errors).toBe(0);
  expect(errors).not.toContain("EPIPE");
});

test("原生更新器拒绝覆盖工作区，失败后清除进度", async () => {
  const directory = await mkdtemp(join(tmpdir(), "update-local-"));
  const app = createRustWebServer({ staticRoot: directory }, directory);
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(origin + "/v1/app-update", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "idempotency-key": crypto.randomUUID(),
      },
      body: JSON.stringify({ version: "0.0.1" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "UPDATE_NOT_AVAILABLE" });
    expect(await (await fetch(origin + "/v1/app-update/progress")).json()).toEqual({
      progress: null,
    });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("同一宿主在主目录和工作树间切换，预览和接续沿用授权的任务目录", async () => {
  const directory = await mkdtemp(join(tmpdir(), "acp-worktree-"));
  const repo = join(directory, "主仓库 main");
  const tree = join(directory, "关联工作树 other");
  registerFixtureAgents(directory);
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const server = createRustWebServer(
    { staticRoot: directory, workspaceRoots: [directory] },
    directory,
  );
  try {
    await mkdir(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q", "-b", "main");
    git("config", "core.hooksPath", join(directory, "empty-hooks"));
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=test",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-qm",
      "initial",
    );
    git("worktree", "add", "-q", "-b", "other", tree);
    const project = seedProject(store, "repo", repo);
    const base =
      (await server.listen({ host: "127.0.0.1", port: 0 })) + "/v1/projects/" + project.id;
    const post = (path: string, data: object, key = crypto.randomUUID()) =>
      fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(data),
      });
    const prompt = {
      type: "acp-prompt",
      engine: "codex",
      initialConfig: null,
      input: { type: "prompt", text: "hello", attachments: [], skills: [] },
    };
    expect((await post("/tasks", { engine: "unsupported" })).status).toBe(400);
    expect((await post("/submissions", { ...prompt, engine: "unsupported" })).status).toBe(400);
    expect((await post("/submissions", prompt)).status).toBe(201);
    const reply = await post("/submissions", { ...prompt, workspacePath: tree });
    expect(reply.status).toBe(201);
    const { taskId, createdTask } = (await reply.json()) as {
      taskId: string;
      createdTask: { workspacePath: string };
    };
    await expect
      .poll(() => readTask(store, taskId), { timeout: 10000 })
      .toMatchObject({ status: "idle", preview: "hello" });
    expect((await fetch(base + "/tasks/" + taskId)).status).toBe(200);
    const next = {
      ...prompt,
      engine: "acp-fixture",
      configOverrides: {},
      continuationSourceTaskId: taskId,
    };
    expect((await post("/submissions", { ...next, workspacePath: repo })).status).toBe(400);
    const continued = await post("/submissions", next);
    expect(continued.status).toBe(201);
    expect(await continued.json()).toMatchObject({
      createdTask: { workspacePath: createdTask.workspacePath },
    });
    const preview = (workspacePath: string) =>
      post("/acp/codex/preview", { values: {}, workspacePath });
    expect((await preview(tree)).status).toBe(200);
    expect((await preview(directory)).status).toBe(400);
    const startKey = crypto.randomUUID();
    const startBody = {
      rootPath: project.roots[0]?.path,
      worktreePath: tree,
      engine: "codex",
    };
    // 旧 git-worktree.test.ts 要求目标必须来自当前仓库的工作树列表。
    const unrelated = join(directory, "其他仓库");
    git("init", "-q", unrelated);
    expect((await post("/tasks", { ...startBody, worktreePath: unrelated })).status).toBe(400);
    const started = await post("/tasks", startBody, startKey);
    expect(started.status).toBe(201);
    const result = await started.json();
    expect(result).toMatchObject({ task: { workspacePath: createdTask.workspacePath } });
    const retry = await post("/tasks?x=1", startBody, startKey);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(result);
    expect((await post("/tasks?x=2", { engine: "codex" }, startKey)).status).toBe(409);
    git("worktree", "remove", tree);
    const task = "/tasks/" + taskId;
    const cached = {
      writeAccess: "unavailable",
      turns: [expect.objectContaining({ status: "completed" })],
    };
    expect(await (await fetch(base + task)).json()).toMatchObject({ snapshot: cached });
    expect(await (await fetch(base + task + "/navigation")).json()).toMatchObject({
      task: { snapshot: cached },
    });
    expect((await post("/submissions", { ...prompt, taskId })).status).toBe(400);
    expect((await post(task + "/fork", {})).status).toBe(400);
    expect((await post(task + "/unsubscribe", {})).status).toBe(200);
    // 原位置被普通目录占用时仍需拒绝访问，不能把它当作原工作树。
    await mkdir(tree);
    expect((await fetch(base + task)).status).toBe(400);
    expect((await post(task + "/archive", {})).status).toBe(400);
    await rm(tree, { recursive: true });
    expect((await post(task + "/archive", {})).status).toBe(200);
    expect((await post(task + "/unarchive", {})).status).toBe(200);
    const deleted = await fetch(base + task, {
      method: "DELETE",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: "{}",
    });
    expect(deleted.status).toBe(200);
    expect(readTask(store, taskId)).toBeUndefined();
  } finally {
    await server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("后台退出超时期间等待回收，强制退出后恢复中断任务", { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "host-timeout-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const script = join(directory, "host.mjs");
  const start = () =>
    createRustWebServer({ staticRoot: directory }, directory, process.env, script);
  const owner = start();
  const peer = start();
  const listen = { host: "127.0.0.1", port: 0 };
  const progress = "/v1/acp/registry/progress";
  try {
    await writeFile(
      script,
      `
      import {createInterface} from "node:readline";
      import {writeFileSync} from "node:fs";
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method}=JSON.parse(line);
        if (method === "agents.progress") {
          console.log(JSON.stringify({id,result:{pid:process.pid}}));
        } else {
          writeFileSync(new URL("./pending",import.meta.url),"ready");
        }
      }
      writeFileSync(new URL("./closing",import.meta.url),"ready");
      setTimeout(()=>{},8000);
    `,
    );
    const origin = await owner.listen(listen);
    const response = await fetch(origin + progress);
    const { pid } = (await response.json()) as { pid: number };
    store
      .prepare("INSERT INTO managed_tasks VALUES('task',?, ?,?,'codex','session',?,0,0,'active')")
      .run(null, "test", directory, 1);
    // 保留未完成的 HTTP 请求，确保父进程的强杀时限也覆盖请求收尾和宿主回收。
    const pending = fetch(origin + "/v1/acp/agents/codex").catch(() => null);
    await expect
      .poll(() => readFile(join(directory, "pending"), "utf8").catch(() => ""))
      .toBe("ready");
    const closing = owner.close();
    await expect
      .poll(() => readFile(join(directory, "closing"), "utf8").catch(() => ""), { timeout: 5000 })
      .toBe("ready");
    // 旧进程仍在清理，新客户端等待锁交接；不能复用已关闭的宿主。
    const reconnect = peer.listen(listen);
    expect(readTask(store, "task")).toMatchObject({ status: "active" });
    const forwarded = await fetch((await reconnect) + progress);
    expect(forwarded.status).toBe(200);
    expect(await forwarded.json()).not.toMatchObject({ pid });
    await peer.close();
    await Promise.all([closing, pending]);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(readTask(store, "task")).toMatchObject({ status: "idle" });
  } finally {
    await Promise.all([owner.close(), peer.close()]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("宿主崩溃后恢复任务状态，重建时沿用后台启动时间", async () => {
  const directory = await mkdtemp(join(tmpdir(), "host-exit-"));
  const store = legacyDatabase(join(directory, "state-v2.sqlite3"));
  const script = join(directory, "exit.mjs");
  // 从其他智能体的终端启动时可能继承旧值，后台要覆盖它。
  const environment = { ...process.env, CODEXLY_APP_STARTED_AT_MS: "1" };
  const server = createRustWebServer({ staticRoot: directory }, directory, environment, script);
  try {
    await writeFile(
      script,
      `
      import { appendFileSync } from "node:fs";
      appendFileSync(new URL("starts", import.meta.url), String(process.env.CODEXLY_APP_STARTED_AT_MS) + "\\n");
      process.stdin.once("data", () => process.exit(1));
    `,
    );
    const before = Date.now();
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const ready = Date.now();
    store
      .prepare("INSERT INTO managed_tasks VALUES('task',?, ?,?,'codex','session',?,0,0,'active')")
      .run(null, "test", directory, 1);
    expect((await fetch(origin + "/v1/acp/registry/progress")).status).toBe(503);
    await expect
      .poll(() => readTask(store, "task"), { timeout: 5000 })
      .toMatchObject({ status: "idle", sessionId: "session" });
    expect((await fetch(origin + "/v1/acp/registry/progress")).status).toBe(503);
    const [first, ...restarts] = (await readFile(join(directory, "starts"), "utf8"))
      .trim()
      .split("\n")
      .map(Number);
    expect(first).toBeGreaterThanOrEqual(before);
    expect(first).toBeLessThanOrEqual(ready);
    expect(restarts).toEqual([first]);
  } finally {
    await server.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("切换临时目录后，已授权的旧任务仍能在原目录续聊，新任务使用当前目录", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "temporary-root-")));
  const alias = join(directory, "alias");
  const before = join(directory, "before");
  const after = join(directory, "after");
  const data = join(directory, "data");
  await mkdir(data);
  const store = legacyDatabase(join(data, "state-v2.sqlite3"));
  // 使用真正的编译宿主，只替换外部 Agent。使用原生 thread/resume 续聊时必须恢复原绑定。
  const agents = join(data, "engines/acp/agents");
  await mkdir(agents, { recursive: true });
  await writeFile(
    join(agents, "codex.json"),
    JSON.stringify({
      name: "Codex",
      engine: "codex",
      enabled: true,
      command: process.execPath,
      args: [fileURLToPath(new URL("../tests/fixtures/fake-acp-agent.mjs", import.meta.url))],
      env: { CODEXLY_FIXTURE_CONTROL: directory, CODEX_HOME: join(data, ".codex") },
    }),
  );
  const server = (...workspaceRoots: string[]) =>
    createRustWebServer({ staticRoot: join(directory, "web"), workspaceRoots }, data, {
      ...process.env,
      HOME: directory,
      USERPROFILE: directory,
      CODEX_HOME: join(data, ".codex"),
    });
  const first = server(alias);
  const second = server(after, before);
  const restricted = server(after);
  const listen = { host: "127.0.0.1", port: 0 };
  const post = (url: string, body: object) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(body),
    });
  const prompt = {
    type: "acp-prompt",
    engine: "codex",
    input: { type: "prompt", text: "hello", attachments: [], skills: [] },
  };
  try {
    await mkdir(before);
    await mkdir(after);
    // 显式模拟 macOS 临时目录别名，确保两种创建入口都使用真实路径。
    await symlink(before, alias, "junction");
    const origin = await first.listen(listen);
    await writeFile(join(before, "note.txt"), "旧链接");
    const link = new URLSearchParams({ path: join(alias, "note.txt") }).toString();
    expect(await (await fetch(origin + "/v1/temporary/files/download?" + link)).text()).toBe(
      "旧链接",
    );
    const created = await post(origin + "/v1/temporary/submissions", {
      ...prompt,
      initialConfig: null,
      workspacePath: alias,
    });
    expect(created.status).toBe(201);
    const { taskId } = (await created.json()) as { taskId: string };
    const read = () => readTask(store, taskId);
    await expect.poll(read, { timeout: 10000 }).toMatchObject({ status: "idle", cwd: before });
    const sessionId = read()?.["sessionId"];
    expect(sessionId).toBeTypeOf("string");
    await first.close();

    const base = (await second.listen(listen)) + "/v1/temporary";
    const path = "/tasks/" + taskId;
    expect((await fetch(base + path)).status).toBe(200);
    // 不同入口的默认目录中存在同名文件，下载必须沿用原任务目录和当前入口权限。
    await writeFile(join(after, "note.txt"), "新目录");
    const download =
      "/files/download?" + new URLSearchParams({ path: "note.txt", taskId }).toString();
    expect(await (await fetch(base + download)).text()).toBe("旧链接");
    expect((await post(base + "/submissions", { ...prompt, taskId })).status).toBe(201);
    await expect
      .poll(read, { timeout: 10000 })
      .toMatchObject({ status: "idle", cwd: before, sessionId });
    expect((await readFile(join(directory, "loaded"), "utf8")).split("\n")).toContain(sessionId);
    expect(await (await post(base + "/tasks", { engine: "codex" })).json()).toMatchObject({
      task: { workspacePath: after },
    });
    expect(
      (await post(base + "/submissions", { ...prompt, taskId, workspacePath: after })).status,
    ).toBe(400);
    expect(
      (await post(base + "/submissions", { ...prompt, initialConfig: null, workspacePath: before }))
        .status,
    ).toBe(400);

    const limitedOrigin = await restricted.listen(listen);
    const limited = limitedOrigin + "/v1/temporary";
    expect((await fetch(limited + path)).status).toBe(400);
    expect((await fetch(limited + download)).status).toBe(400);
    expect((await post(limited + "/submissions", { ...prompt, taskId })).status).toBe(400);
    // 另一端登记的项目即使直接使用项目根，也必须受当前 Web 实例的目录限制。
    const project = seedProject(store, "旧项目", before);
    const endpoint = limitedOrigin + "/v1/projects/" + project.id;
    const denied = await post(endpoint + "/tasks", { engine: "codex" });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ code: "PROJECT_PATH_OUTSIDE_WORKSPACE" });

    expect((await post(base + path + "/rename", { title: "private-title" })).ok).toBe(true);
    const search = "/v1/search/tasks?query=private-title&archived=false&kind=tasks";
    expect(await (await fetch(new URL(search, base))).json()).toMatchObject({
      data: [{ task: { id: taskId } }],
    });
    expect(await (await fetch(limitedOrigin + search)).json()).toMatchObject({ data: [] });
    // 同一后台的另一个入口不能通过目录、队列或计划操作未授权项目。
    expect(await (await fetch(limitedOrigin + "/v1/projects")).json()).toMatchObject({ data: [] });
    expect((await fetch(endpoint + "/tasks/catalog")).status).toBe(400);
    expect((await post(endpoint + "/rename", { name: "denied" })).status).toBe(400);
    expect((await post(endpoint + "/remove", { permanent: true })).status).toBe(400);
    // 同一临时空间有两个目录的任务。重放只传递隐藏事件的游标，新事件仍能正常接收。
    const replay = new WebSocket(limited.replace("http:", "ws:") + "/events?afterSequence=0", {
      origin: limitedOrigin,
    });
    const frames: string[] = [];
    replay.on("message", (frame: unknown) => frames.push(String(frame)));
    try {
      await once(replay, "message", { signal: AbortSignal.timeout(3000) });
      const visible = await post(limited + "/submissions", { ...prompt, initialConfig: null });
      expect(visible.status).toBe(201);
      const own = (await visible.json()) as { taskId: string };
      await expect.poll(() => frames.join(""), { timeout: 5000 }).toContain(own.taskId);
      expect(frames.join("")).not.toContain(taskId);
      expect(frames.join("")).toContain("event.hidden");
    } finally {
      replay.terminate();
    }
    // 两个实例共享同一宿主，各自的默认目录不能互相覆盖。
    const peer = (await first.listen(listen)) + "/v1/temporary";
    expect((await fetch(peer + path)).status).toBe(200);
    expect(await (await post(peer + "/tasks", { engine: "codex" })).json()).toMatchObject({
      task: { workspacePath: before },
    });
  } finally {
    await Promise.all([first.close(), second.close(), restricted.close()]);
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("旧全局设置不会返回已失效的默认引擎或其模型", async () => {
  const root = await mkdtemp(join(tmpdir(), "unsupported-default-"));
  registerFixtureAgents(root);
  const db = legacyDatabase(join(root, "state-v2.sqlite3"));
  const server = createRustWebServer({ staticRoot: join(root, "web") }, root);
  try {
    db.exec(`INSERT INTO global_settings(id,approval_policy,approvals_reviewer,model,reasoning_effort,sandbox_mode,updated_at,default_agent,commit_message_model)
      VALUES(1,'on-request','user','test','high','read-only','2026-01-01','unsupported','old-model')`);
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(origin + "/v1/settings");
    expect(response.status).toBe(200);
    const { settings } = (await response.json()) as { settings: Record<string, unknown> };
    expect(settings["defaultAgent"]).toBe("codex");
    expect(settings["defaultModel"]).not.toBe("old-model");
  } finally {
    await server.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("首次读取和修改偏好沿用旧版桌面模型，保留原始文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "shared-preferences-"));
  const server = createRustWebServer({ staticRoot: join(root, "web") }, root);
  const legacy = JSON.stringify({
    version: 1,
    global: { defaultAgent: "acp-fixture", commitMessageModel: "legacy-model" },
  });
  const path = join(root, "agent-settings.json");
  try {
    await writeFile(path, legacy);
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const endpoint = origin + "/v1/application-preferences";
    const expected = { defaultAgent: "acp-fixture", defaultModel: "legacy-model" };
    expect(await (await fetch(endpoint)).json()).toMatchObject(expected);
    const patched = await fetch(endpoint, {
      method: "PATCH",
      headers: { "content-type": "application/json", "idempotency-key": "save" },
      body: JSON.stringify({ followUpBehavior: "steer" }),
    });
    expect(await patched.json()).toMatchObject({ ...expected, followUpBehavior: "steer" });
    expect(await readFile(path, "utf8")).toBe(legacy);
    await writeFile(path, "broken");
    expect(await (await fetch(endpoint)).json()).toMatchObject(expected);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("共享宿主批量删除按排他日期筛选，只删除仍在归档的任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "shared-archive-"));
  const store = legacyDatabase(join(root, "state-v2.sqlite3"));
  const server = createRustWebServer({ staticRoot: join(root, "web"), standaloneCwd: root }, root);
  try {
    const insert = store.prepare(
      "INSERT INTO managed_tasks VALUES(?,NULL,'ACP',?,'codex',NULL,?,0,?,'idle')",
    );
    insert.run("old", root, 99, 1);
    insert.run("boundary", root, 100, 1);
    insert.run("active", root, 98, 0);
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const remove = (body: unknown, key: string) =>
      fetch(origin + "/v1/temporary/tasks/archived", {
        method: "DELETE",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
    expect((await remove({ updatedBefore: null }, "invalid")).status).toBe(400);
    const result = await remove({ updatedBefore: "1970-01-01T00:01:40Z" }, "archive");
    expect(await result.json()).toEqual({ deletedCount: 1, failedCount: 0 });
    expect(readTask(store, "old")).toBeUndefined();
    expect(readTask(store, "boundary")).toBeDefined();
    expect(readTask(store, "active")).toBeDefined();
  } finally {
    await server.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
