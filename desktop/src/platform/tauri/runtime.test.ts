import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let channelHandler: ((event: unknown) => void) | undefined;
const invoke = vi.fn(async (_command: string) => ({ lastSeq: 1, provider: null as string | null, status: "idle" }));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    public constructor(handler: (event: unknown) => void) {
      let deliveryId = 0;
      channelHandler = (event) => handler({ ...(event as object), streamId: 1, deliveryId: ++deliveryId });
    }
  },
  invoke,
}));

describe("Tauri runtime recovery", () => {
  beforeEach(() => {
    invoke.mockClear();
    vi.resetModules();
  });

  afterEach(() => vi.unstubAllGlobals());

  it("reconnects a recreated WebView without starting an already ready runtime", async () => {
    invoke.mockResolvedValueOnce({ lastSeq: 8, provider: "codex", status: "ready" });
    const runtime = await import("./runtime.js");

    expect(await runtime.connectAcpEvents()).toEqual({
      lastSeq: 8, provider: "codex", status: "ready",
    });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(["connect_runtime"]);
  });

  it("reconnects the event channel after the backend reports failure", async () => {
    const runtime = await import("./runtime.js");
    await runtime.connectAcpEvents();
    channelHandler?.({
      data: { provider: "codex", seq: 3, status: "failed" },
      type: "runtimeStatus",
    });
    await runtime.connectAcpEvents();

    expect(invoke.mock.calls.filter(([command]) => command === "connect_runtime")).toHaveLength(2);
  });

  it("ACP 公共健康检查使用默认原生传输，idle 时也不启动 Codex", async () => {
    // 保留真实客户端与连接函数，只替换 Tauri IPC，核对默认装配而非注入的握手替身。
    const { TauriSidebarClient } = await import("./sidebar-client.js");
    const client = new TauriSidebarClient();
    const capabilities = await client.getCapabilities();
    vi.spyOn(client, "getCapabilities").mockResolvedValue({ ...capabilities, runtime: "acp" });
    await expect(client.getHealth()).resolves.toEqual({ status: "ok", version: 1 });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(["connect_runtime"]);
  });

  it("replays only the latest buffered agent events in sequence order", async () => {
    const runtime = await import("./runtime.js");
    await runtime.connectAcpEvents();
    for (let sequence = 1; sequence <= 1_025; sequence += 1) {
      channelHandler?.({
        data: { event: { sequence } },
        type: "agentEvent",
      });
    }

    const sequences: number[] = [];
    runtime.subscribeAgentEvents({
      afterSequence: 0,
      onEvent: (event) => sequences.push(event.sequence),
    });

    expect(sequences).toHaveLength(1_024);
    expect(sequences[0]).toBe(2);
    expect(sequences.at(-1)).toBe(1_025);
  });

  it("routes native retention overflow to resync subscribers", async () => {
    const runtime = await import("./runtime.js");
    await runtime.connectAcpEvents();
    const onResyncRequired = vi.fn();
    runtime.subscribeAgentEvents({
      afterSequence: 17,
      onEvent: vi.fn(),
      onResyncRequired,
    });

    channelHandler?.({
      data: {
        latestSequence: 17,
        projectId: "project-a",
        reason: "event_retention_exceeded",
        sessionId: "codeagent-runtime",
        type: "resync.required",
        version: 3,
      },
      type: "resyncRequired",
    });

    expect(onResyncRequired).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-a", type: "resync.required" }),
    );
  });

  it("acknowledges a packet only after synchronous subscribers consume it", async () => {
    const runtime = await import("./runtime.js");
    await runtime.connectAcpEvents();
    invoke.mockClear();
    runtime.subscribeAgentEvents({ afterSequence: 0, onEvent: () => {
      expect(invoke).not.toHaveBeenCalled();
    } });
    channelHandler?.({ type: "agentEvent", data: { event: { sequence: 1 } } });
    expect(invoke).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("acknowledge_runtime_events", { streamId: 1, deliveryIds: [1] });
  });

  it("订阅器抛错后仍确认当前包并继续分发回合断连事件", async () => {
    const runtime = await import("./runtime.js");
    await runtime.connectAcpEvents();
    invoke.mockClear();
    const unsubscribe = runtime.subscribeAgentEvents({
      afterSequence: 0,
      onEvent() {
        throw new Error("事件消费失败");
      },
    });
    const onEvent = vi.fn();
    runtime.subscribeAgentEvents({ afterSequence: 0, onEvent });
    const delta = { sequence: 1, type: "message.delta" };
    const disconnected = { sequence: 2, type: "provider.error", payload: { willRetry: false } };

    expect(() => channelHandler?.({ type: "agentEvent", data: { event: delta } })).not.toThrow();
    unsubscribe();
    channelHandler?.({ type: "agentEvent", data: { event: disconnected } });
    expect(onEvent).toHaveBeenLastCalledWith(disconnected);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("acknowledge_runtime_events", {
      streamId: 1,
      deliveryIds: [1, 2],
    });
  });

  it("records native enqueue latency at the channel callback", async () => {
    vi.stubGlobal("window", { location: { search: "?performance-profile=1" } });
    const runtime = await import("./runtime.js");
    const { applicationPerformanceMetrics } = await import("@/shared/performance/performance-metrics.js");
    await runtime.connectAcpEvents();
    const now = vi.spyOn(Date, "now").mockReturnValue(2_000);
    channelHandler?.({
      type: "agentEvent", enqueuedAtUnixMs: 1_975,
      data: { event: { sequence: 1 } },
    });
    now.mockRestore();
    expect(applicationPerformanceMetrics.snapshot(performance.now()).enqueueToWebViewMs)
      .toMatchObject({ count: 1, p95: 25 });
  });
});
