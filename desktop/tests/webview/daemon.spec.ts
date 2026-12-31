import { browser, expect } from "@wdio/globals";

import { waitForWebviewBridge } from "./bridge-readiness.mjs";

describe("原生 WebView 与独立后台", () => {
  it("在界面启动前校验真实 IPC、事件订阅、取消与窗口权限", async () => {
    await waitForWebviewBridge(async () => {
      if (!await browser.execute(() => Boolean(window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__))) {
        throw new Error("WebView test bridge is unavailable");
      }
    });
    const result = await browser.executeAsync((done) => {
      const { invoke, Channel } = (window as unknown as {
        __TAURI__: { core: typeof import("@tauri-apps/api/core") };
      }).__TAURI__.core;
      const read = async (path: string) => {
        const frame = await invoke<ArrayBuffer>("daemon_request", new Uint8Array(), {
          headers: {
            "x-request-id": crypto.randomUUID(),
            "x-request-method": "GET",
            "x-request-path": path,
          },
        });
        const body = JSON.parse(new TextDecoder().decode(new Uint8Array(frame, 2))) as { status: string };
        return [new DataView(frame).getUint16(0), body.status];
      };
      // 此处直接调用真实 WebView，空请求体、二进制回包和 Channel 不能用 JS mock 代替。
      const probe = async () => {
        const health = await read("/v1/health");
        const blocked = await read("/v1/system/preferences").then(() => false, () => true);
        const requestId = crypto.randomUUID();
        const onEvent = new Channel<{ data: string | null }>();
        let connected = false;
        onEvent.onmessage = (event) => {
          if (event.data !== null) return;
          connected = true;
          void invoke("cancel_native_request", { requestId });
        };
        const status = await invoke("daemon_subscribe", {
          requestId, path: "/v1/workbench/events", onEvent,
        });
        return { health, blocked, connected, status };
      };
      probe().then(done, (error: unknown) => done({ error: JSON.stringify(error) }));
    });
    expect(result).toEqual({ health: [200, "ok"], blocked: true, connected: true, status: 1000 });
  });
});
