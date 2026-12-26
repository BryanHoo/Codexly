import { expect, it, vi } from "vitest";
import { readSourcePage } from "./message-source-attachment.js";

it("reads each UTF-8 character exactly once across page boundaries", async () => {
  const text = "a".repeat(128 * 1024 - 2) + "😀" + "b".repeat(128 * 1024 - 3) + "中尾";
  const file = new Blob([text]);
  const pages = await Promise.all(
    [0, 1, 2].map((page) =>
      readSourcePage("", file.size, page, new AbortController().signal, file),
    ),
  );
  expect(pages.join("")).toBe(text);
});

it("cancels a full response when the server ignores Range", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  using fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
  await expect(readSourcePage("/file", 2_000_000, 0, new AbortController().signal)).rejects.toThrow(
    "range",
  );
  expect(fetch).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});
