import type * as acp from "@agentclientprotocol/sdk/unstable";
import { expect, it, vi } from "vitest";
import type { CodefreeServer } from "./codefree-server.js";
import { runCodefreeTurn } from "./codefree-turn.js";

function fixture() {
  const submitted = Promise.withResolvers<undefined>();
  const cancel = new AbortController();
  const json = vi.fn<() => Promise<unknown>>(() => Promise.resolve({}));
  const server = {
    signal: new AbortController().signal,
    request: vi.fn((path: string, _cwd: string, _body?: unknown, signal?: AbortSignal) => {
      if (path === "/session/ses_test/prompt_async") {
        submitted.resolve(undefined);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      expect(path).toBe("/event");
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener(
                "abort",
                () => {
                  controller.error(signal.reason);
                },
                {
                  once: true,
                },
              );
            },
          }),
        ),
      );
    }),
    json,
  } as unknown as CodefreeServer;
  const client = {
    notify: vi.fn(),
  } as unknown as acp.AgentRequestContext<acp.PromptRequest>["client"];
  let result: string | undefined;
  const running = runCodefreeTurn(
    server,
    "/workspace",
    client,
    { sessionId: "ses_test", prompt: [{ type: "text", text: "检查" }] },
    "",
    "",
    { cancel, admitted: false },
    Promise.resolve([]),
  ).then(({ stopReason }) => {
    result = stopReason;
  });
  return { running, cancel, json, submitted, result: () => result };
}

it("原生确认停止，即使 SSE 一直打开也立即结算回合", async () => {
  vi.useFakeTimers();
  try {
    const { running, cancel, json, submitted, result } = fixture();
    json.mockResolvedValue(true);
    await submitted.promise;
    cancel.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(json).toHaveBeenCalledWith(
      "/session/ses_test/abort",
      "/workspace",
      {},
      expect.any(AbortSignal),
    );
    expect(result()).toBe("cancelled");
    await running;
  } finally {
    vi.useRealTimers();
  }
});

it("终态 SSE 遗失时，按原生状态识别中断并保留仍在运行的回合", async () => {
  vi.useFakeTimers();
  try {
    const { running, json, submitted, result } = fixture();
    json
      .mockResolvedValueOnce({ ses_test: { type: "busy" } })
      .mockResolvedValueOnce({ ses_other: { type: "busy" } });
    await submitted.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(json).toHaveBeenCalledExactlyOnceWith(
      "/session/status",
      "/workspace",
      undefined,
      expect.any(AbortSignal),
    );
    expect(result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(result()).toBe("cancelled");
    await running;
  } finally {
    vi.useRealTimers();
  }
});
