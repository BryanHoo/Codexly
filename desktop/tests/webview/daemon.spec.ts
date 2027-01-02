import { createHash, randomUUID } from "node:crypto";
import type { WebAccessChange, WebAccessStatus } from "@codexly/protocol";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { browser, expect } from "@wdio/globals";
import { withWebGateway } from "./daemon-gateway.js";
import { passthroughNativeCommands } from "./mock-runtime.js";

import { waitForWebviewBridge } from "./bridge-readiness.mjs";

describe("原生 WebView 与独立后台", () => {
  before(async () => {
    await waitForWebviewBridge(async () => {
      if (!(await browser.execute(() => Boolean(window.__CODEAGENT_WEBVIEW_TEST_INVOKE__)))) {
        throw new Error("WebView test bridge is unavailable");
      }
    });
  });

  it("在界面启动前校验真实 IPC、事件订阅、取消与窗口权限", async () => {
    const result = await browser.executeAsync((done) => {
      const { invoke, Channel } = (
        window as unknown as {
          __TAURI__: { core: typeof import("@tauri-apps/api/core") };
        }
      ).__TAURI__.core;
      const read = async (path: string) => {
        const frame = await invoke<ArrayBuffer>("daemon_request", new Uint8Array(), {
          headers: {
            "x-request-id": crypto.randomUUID(),
            "x-request-method": "GET",
            "x-request-path": path,
          },
        });
        const body = JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 2))) as {
          status: string;
        };
        return [new DataView(frame).getUint16(0), body.status];
      };
      // 此处直接调用真实 WebView，空请求体、二进制回包和 Channel 不能用 JS mock 代替。
      const probe = async () => {
        const health = await read("/v1/health");
        const blocked = await read("/v1/system/preferences").then(
          () => false,
          () => true,
        );
        const requestId = crypto.randomUUID();
        const onEvent = new Channel<{ data: string | null; timing?: [number, number] }>();
        let connected = false;
        onEvent.onmessage = (event) => {
          if (event.data === null) return;
          connected = event.data.includes("workbench.ready") && event.timing?.[1] === 1 && event.timing[0] > 0;
          void invoke("cancel_native_request", { requestId });
        };
        const status = await invoke("daemon_subscribe", {
          requestId,
          path: "/v1/workbench/events",
          profile: true,
          onEvent,
        });
        return { health, blocked, connected, status };
      };
      probe().then(done, (error: unknown) => done({ error: JSON.stringify(error) }));
    });
    expect(result).toEqual({ health: [200, "ok"], blocked: true, connected: true, status: 1000 });
  });

  it("桌面启停独立 Web 服务，本机浏览器可以同步管理配对入口", async () => {
    const control = async (change?: WebAccessChange) => {
      const result = await browser.executeAsync((body: string, done) => {
        const { invoke } = (
          window as unknown as { __TAURI__: { core: typeof import("@tauri-apps/api/core") } }
        ).__TAURI__.core;
        invoke<ArrayBuffer>("daemon_request", new TextEncoder().encode(body), {
          headers: {
            "x-request-id": crypto.randomUUID(),
            "x-request-method": body ? "PATCH" : "GET",
            "x-request-path": "/v1/web-access",
            "x-request-content-type": "application/json",
          },
        }).then(
          (frame) => done({
            status: new DataView(frame).getUint16(0),
            body: JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 2))) as WebAccessStatus,
          }),
          () => done({ status: 0 }),
        );
      }, change ? JSON.stringify(change) : "") as { status: number; body: WebAccessStatus };
      expect(result.status).toBe(200);
      return result.body;
    };
    expect(await control()).toEqual({ enabled: false });
    const active = await control({ enabled: true });
    if (!active.enabled) throw new Error("Missing local gateway");
    const local = active.localUrl;
    try {
      expect(await (await fetch(local + "/v1/access")).json()).toMatchObject({
        mode: "local", authenticated: true,
      });
      expect(await (await fetch(local + "/v1/web-access")).json()).toEqual(active);
      expect(await (await fetch(local)).text()).toContain("/assets/");
      const reply = await fetch(local + "/v1/web-access", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: local },
        body: JSON.stringify({ revision: active.revision, lanEnabled: true, password: "Aa4" + randomUUID() }),
      });
      expect(reply.status).toBe(200);
      const updated = await control();
      expect(updated).toEqual(await reply.json());
      if (!updated.enabled || !updated.lanPort) throw new Error("Missing pairing gateway");
      const lan = "http://127.0.0.1:" + String(updated.lanPort);
      expect((await fetch(lan + "/v1/projects")).status).toBe(401);
      const closed = await control({ revision: updated.revision, lanEnabled: false });
      expect(closed).toMatchObject({ lanPort: null, passwordSet: true });
      expect(await fetch(lan + "/v1/health").then(() => true, () => false)).toBe(false);
      expect(await (await fetch(local + "/v1/web-access")).json()).toEqual(closed);
    } finally {
      expect(await control({ enabled: false })).toEqual({ enabled: false });
    }
    expect(await fetch(local + "/v1/health").then(() => true, () => false)).toBe(false);
  });

  it("保存真实 PNG 并通过受限资源协议原样读取和删除", async () => {
    await passthroughNativeCommands(["daemon_request"]);
    const result = await browser.executeAsync((done) => {
      const check = async () => {
        const storage = await window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__!.wallpapers();
        const id = crypto.randomUUID();
        // 生成不可压缩的图片，覆盖大于普通 IPC 消息的真实二进制读写。
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 768;
        const context = canvas.getContext("2d")!;
        const image = context.createImageData(canvas.width, canvas.height);
        for (let i = 0; i < image.data.length; i += 65536) {
          crypto.getRandomValues(image.data.subarray(i, i + 65536));
        }
        context.putImageData(image, 0, 0);
        const blob = await new Promise<Blob>((resolve,reject) =>
          canvas.toBlob((file) => file ? resolve(file) : reject(new Error("PNG unavailable")), "image/png"),
        );
        const name = "桌面背景.png";
        await storage.update({ deletedImageIds: [], imagesToSave: [{ id, blob, createdAt: 42, name }] });
        try {
          const record = (await storage.list()).find((item) => item.id === id);
          if (!record?.assetUrl || record.name !== name) throw new Error("Missing wallpaper");
          const response = await fetch(record.assetUrl);
          const source = new Uint8Array(await blob.arrayBuffer());
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.length <= 1024 * 1024 || bytes.length !== source.length || !bytes.every((v,i) => v === source[i])) {
            throw new Error("Wallpaper bytes changed");
          }
        } finally {
          await storage.update({ deletedImageIds: [id], imagesToSave: [] });
        }
        return (await storage.read(id)) === null;
      };
      check().then(done, (error: unknown) => done(String(error)));
    });
    expect(result).toBe(true);
  });

  it("WebView 通过同一事件连接保护历史，关闭订阅后释放", async () => {
    await passthroughNativeCommands([
      "daemon_request",
      "daemon_subscribe",
      "daemon_send",
      "acknowledge_runtime_events",
      "cancel_native_request",
    ]);
    await withWebGateway(async (web) => {
      const { task } = await web.startTask("temporary", { idempotencyKey: randomUUID() });
      const { checkpoint } = await web.readTask("temporary", task.id, { summary: true });
      // 只读 WDIO 自己的隔离目录。空任务在实际读取时才领取缓存，覆盖 WebView 到后台的上行帧。
      const locks = new DatabaseSync(join(process.env.CODEXLY_WDIO_DATA!, "state.sqlite3"), {
        readOnly: true,
      });
      try {
        const hash = createHash("sha256").update(task.id).digest("hex");
        const locked = locks.prepare(
          "SELECT 1 FROM acp_storage_locks WHERE resource LIKE 'history-cache:%' || ?",
        );
        const ready = await browser.executeAsync(
          (id, cursor, done) => {
            const bridge = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__!;
            void bridge.connect().then(
              (client) => {
                const stop = client.subscribeEvents({
                  projectId: "temporary",
                  afterSequence: cursor.sequence,
                  sessionId: cursor.sessionId,
                  onEvent: () => undefined,
                  onTaskViewsReady: (publish) => {
                    publish([id]);
                    void client.getPerformanceMetrics().then(
                      ({ projects }) => done(projects.some(({ projectId, activeClients }) =>
                        projectId === "temporary" && activeClients > 0,
                      )),
                      () => done(false),
                    );
                  },
                  onResyncRequired: () => done(false),
                  onError: () => done(false),
                });
                bridge.handlers.stopHistory = stop;
              },
              () => done(false),
            );
          },
          task.id,
          checkpoint,
        );
        expect(ready).toBe(true);
        await browser.waitUntil(async () => {
          await web.readTask("temporary", task.id, { summary: true });
          return Boolean(locked.get(hash));
        });
        await browser.execute(() => {
          const handlers = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__!.handlers;
          handlers.stopHistory?.({});
          delete handlers.stopHistory;
        });
        await browser.waitUntil(() => !locked.get(hash));
      } finally {
        locks.close();
      }
    });
  });

  it("两个 SDK 复用任务回执，Web 改名通过实际订阅到达桌面，桌面置顶回写 Web", async () => {
    await passthroughNativeCommands([
      "daemon_request",
      "daemon_subscribe",
      "daemon_send",
      "acknowledge_runtime_events",
      "cancel_native_request",
    ]);
    await withWebGateway(async (web) => {
      const idempotencyKey = randomUUID();
      const { task } = await web.startTask("temporary", { idempotencyKey });
      const expectedTitle = "跨端任务 " + task.id;
      // 原生端重投同一个请求。等真实事件流就绪后再从 Web 改名，避免靠定时拉取通过测试。
      const nativeId = await browser.executeAsync(
        (key, title, done) => {
          const bridge = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__!;
          const observe = async () => {
            const client = await bridge.connect();
            const { task } = await client.startTask("temporary", { idempotencyKey: key });
            await new Promise<void>((resolve) => {
              const stop = client.subscribeWorkbenchChanges((change) => {
                if (change.type === "workbench.ready") resolve();
                if (change.type !== "catalog.changed" || !change.tasks.includes("temporary"))
                  return;
                void client.listTasks("temporary").then(({ data }) => {
                  if (data.some((row) => row.id === task.id && row.title === title)) {
                    stop();
                    bridge.defaults["renamedTask"] = task.id;
                  }
                });
              });
            });
            return task.id;
          };
          observe().then(done, (error: unknown) => done(String(error)));
        },
        idempotencyKey,
        expectedTitle,
      );
      expect(nativeId).toBe(task.id);
      await web.renameTask("temporary", task.id, expectedTitle);
      await browser.waitUntil(
        async () =>
          (await browser.execute(
            () => window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__?.defaults["renamedTask"],
          )) === task.id,
      );
      const pinned = await browser.executeAsync((id, done) => {
        const client = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__!.connect();
        client
          .then((sdk) => sdk.pinTask("temporary", id, true))
          .then(
            ({ task }) => done(task.pinned),
            (error: unknown) => done(String(error)),
          );
      }, task.id);
      expect(pinned).toBe(true);
      const page = await web.listTasks("temporary");
      expect(page.data.filter((row) => row.id === task.id)).toEqual([
        expect.objectContaining({ title: expectedTitle, pinned: true }),
      ]);
    });
  });
});
