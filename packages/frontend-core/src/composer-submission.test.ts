import { expect, it, vi } from "vitest";
import { mapPromptAttachments, promptInputError } from "./composer-submission.js";

it("普通文件只发链接，音频类型和扩展名不要求模型支持原生音频", () => {
  const files = [
    { kind: "file", mediaType: "audio/mpeg", name: "recording.mp3" },
    { kind: "file", mediaType: "application/octet-stream", name: "demo.webm" },
  ];
  expect(promptInputError(false, "", files, 0, ["text"])).toBeUndefined();
  expect(promptInputError(true, "目标", files, 0, ["text"])).toBe(
    "composer.goalStructuredInputUnsupported",
  );
});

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
