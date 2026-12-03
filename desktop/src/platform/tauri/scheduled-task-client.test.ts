import { describe, expect, it, vi } from "vitest";

import { TauriSidebarClient, type InvokeImplementation } from "./sidebar-client.js";

const schedule = { atUnixMs: 2_000_000_000_000, type: "once" } as const;

describe("scheduled task client", () => {
  it("previews at most five dates without connecting the provider", async () => {
    const invoke = vi.fn(async () => ({ dates: [2_000_000_000_000] }));
    const ensureRuntime = vi.fn();
    const client = new TauriSidebarClient({ invoke: invoke as InvokeImplementation, ensureRuntime });
    expect(await client.previewScheduledTask(schedule)).toEqual({ dates: [2_000_000_000_000] });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("preview_scheduled_task", { schedule: schedule });
    expect(ensureRuntime).not.toHaveBeenCalled();
  });
  it("preserves a native string rejection as a detailed Error", async () => {
    const invoke = vi.fn(async () =>
      Promise.reject("invalid args `schedule`: missing field `atUnixMs`"),
    );
    const client = new TauriSidebarClient({
      ensureRuntime: vi.fn(async () => undefined),
      invoke: invoke as InvokeImplementation,
    });

    await expect(client.previewScheduledTask(schedule)).rejects.toEqual(
      expect.objectContaining({
        message: "invalid args `schedule`: missing field `atUnixMs`",
      }),
    );
  });
});
