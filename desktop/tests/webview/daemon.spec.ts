import { createHash, randomUUID } from "node:crypto";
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
        const onEvent = new Channel<{ data: string | null }>();
        let connected = false;
        onEvent.onmessage = (event) => {
          if (event.data !== null) return;
          connected = true;
          void invoke("cancel_native_request", { requestId });
        };
        const status = await invoke("daemon_subscribe", {
          requestId,
          path: "/v1/workbench/events",
          onEvent,
        });
        return { health, blocked, connected, status };
      };
      probe().then(done, (error: unknown) => done({ error: JSON.stringify(error) }));
    });
    expect(result).toEqual({ health: [200, "ok"], blocked: true, connected: true, status: 1000 });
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
                    done(true);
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
