import { expect, it, vi } from "vitest";
import { mapPromptAttachments } from "./composer-submission.js";

it.each([2, 8])(
  "stops dispatching queued files on cancellation or failure (%i cores)",
  async (cores) => {
    vi.stubGlobal("navigator", { hardwareConcurrency: cores });
    try {
      const slots = cores === 2 ? 2 : 4;
      const files = Array.from({ length: 12 }, (_, i) => i);
      const stop = new AbortController();
      const held = Promise.withResolvers<number>();
      const upload = vi.fn(() => held.promise);
      const cancelled = mapPromptAttachments(files, upload, stop.signal);
      stop.abort();
      held.resolve(1);
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      expect(upload).toHaveBeenCalledTimes(slots);

      const retry = vi.fn((i: number) =>
        i === 0 ? Promise.reject(new Error("offline")) : Promise.resolve(i),
      );
      await expect(mapPromptAttachments(files, retry)).rejects.toThrow("offline");
      expect(retry).toHaveBeenCalledTimes(slots);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
