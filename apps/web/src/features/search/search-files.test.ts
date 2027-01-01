import { describe, expect, it, vi } from "vitest";

import { searchFiles } from "@codexly/workbench/search-files";

const projects = Array.from({ length: 6 }, (_, index) => ({
  id: `p${String(index)}`,
  name: `Project ${String(index)}`,
  createdAt: "2026-09-15T00:00:00Z",
  roots: [{ id: `r${String(index)}`, path: `/p${String(index)}` }],
}));

function clientWithResults(count: number) {
  return {
    stopProjectFileSearch: vi.fn(),
    searchProjectFiles: vi.fn((projectId: string, rootPath: string) =>
      Promise.resolve({
        data: Array.from({ length: count }, (_, index) => ({
          name: `${String(index)}.ts`,
          path: `${String(index)}.ts`,
          rootId: projectId,
          rootPath,
        })),
      }),
    ),
  };
}

describe("global file search result limit", () => {
  it("resumes inside the next root without dropping the rest of its page", async () => {
    const client = clientWithResults(30);
    const signal = new AbortController().signal;
    const page = await searchFiles(client, projects, "ts", signal);
    expect(page.nextCursor).toBe("1:19.ts");
    client.searchProjectFiles.mockClear();
    await searchFiles(client, projects, "ts", signal, page.nextCursor);
    expect(client.searchProjectFiles).toHaveBeenCalledWith("p1", "/p1", "ts", expect.any(String), {
      signal,
      cursor: "19.ts",
    });
  });
  it("keeps exact matches first and cancels unused prefetches", async () => {
    const client = clientWithResults(50);
    const page = await searchFiles(client, projects, " 9.TS ", new AbortController().signal);
    expect(page.files[0]?.path).toBe("9.ts");
    expect(client.searchProjectFiles.mock.lastCall).toMatchObject([
      "p1",
      "/p1",
      " 9.TS ",
      expect.any(String),
      { signal: { aborted: true } },
    ]);
  });
  it("stops dispatching roots after one root fills the result limit", async () => {
    const client = clientWithResults(50);
    const page = await searchFiles(client, projects, "ts", new AbortController().signal);

    expect(client.searchProjectFiles).toHaveBeenCalledTimes(2);
    expect(page.files).toHaveLength(50);
    expect(page.truncated).toBe(true);
  });

  it("stops dispatching roots when concurrent results reach the limit", async () => {
    const client = clientWithResults(25);
    const page = await searchFiles(client, projects, "ts", new AbortController().signal);

    expect(client.searchProjectFiles).toHaveBeenCalledTimes(3);
    expect(page.files).toHaveLength(50);
    expect(page.truncated).toBe(true);
  });

  it("does not mark a complete search with exactly 50 results as truncated", async () => {
    const client = clientWithResults(25);
    const page = await searchFiles(
      client,
      projects.slice(0, 2),
      "ts",
      new AbortController().signal,
    );

    expect(client.searchProjectFiles).toHaveBeenCalledTimes(2);
    expect(page.files).toHaveLength(50);
    expect(page.truncated).toBe(false);
  });
});
