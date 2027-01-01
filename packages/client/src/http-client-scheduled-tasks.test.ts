import { describe, expect, it, vi } from "vitest";

import { CodexlyClient } from "./http-client.js";
import { jsonResponse } from "./http-client.test-support.js";

const schedule = { atUnixMs: 2_000_000_000_000, type: "once" } as const;
describe("CodexlyClient scheduled tasks", () => {
  it("posts schedule previews and validates the bounded response", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ dates: [2_000_000_000_000] }));
    const client = new CodexlyClient({ fetch: fetchMock });
    await expect(client.previewScheduledTask(schedule)).resolves.toEqual({
      dates: [2_000_000_000_000],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/scheduled-tasks/preview",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ schedule }),
      }),
    );
    fetchMock.mockResolvedValue(jsonResponse({ dates: Array.from({ length: 6 }, () => 1) }));
    await expect(client.previewScheduledTask(schedule)).rejects.toThrow();
  });
});
