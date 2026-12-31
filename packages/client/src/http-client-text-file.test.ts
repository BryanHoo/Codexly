import { expect, it, vi } from "vitest";
import { CodexlyClient } from "./http-client.js";
import { jsonResponse } from "./http-client.test-support.js";
it("reads and conditionally saves project text through the shared contract", async () => {
  const version = "a".repeat(64);
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse({ path: "a.md", content: "# A", version }))
    .mockResolvedValueOnce(jsonResponse({ version }));
  const client = new CodexlyClient({ fetch: fetchMock });
  expect(await client.readProjectTextFile("project", "/root", "a.md")).toEqual({
    path: "a.md",
    content: "# A",
    version,
  });
  await client.saveProjectTextFile("project", "/root", {
    path: "a.md",
    content: "# B",
    expectedVersion: version,
  });
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/v1/projects/project/files/text?path=a.md&rootPath=%2Froot",
  );
  expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({
    path: "a.md",
    content: "# B",
    expectedVersion: version,
  });
});

it("preserves the conflict code for the editor instead of accepting a stale save", async () => {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      jsonResponse(
        { code: "TEXT_FILE_CONFLICT", message: "File changed", retryable: false },
        { status: 409 },
      ),
    );
  const client = new CodexlyClient({ fetch: fetchMock });
  await expect(
    client.saveProjectTextFile("project", "/root", {
      path: "a.md",
      content: "mine",
      expectedVersion: "a".repeat(64),
    }),
  ).rejects.toMatchObject({ code: "TEXT_FILE_CONFLICT", status: 409 });
});

it("checks metadata revisions through an abortable small response", async () => {
  const revision = "b".repeat(64);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ revision }));
  const client = new CodexlyClient({ fetch: fetchMock });
  const controller = new AbortController();
  expect(
    await client.readProjectTextFileRevision("p", "/root", "a.txt", { signal: controller.signal }),
  ).toEqual({ revision });
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/v1/projects/p/files/text/revision?path=a.txt&rootPath=%2Froot",
  );
  expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeDefined();
});

it("临时会话读取、保存和打开使用同一任务范围，任务标识不进入文件正文", async () => {
  const version = "a".repeat(64);
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse({ path: "a.md", content: "# A", version }))
    .mockResolvedValueOnce(jsonResponse({ version }))
    .mockResolvedValueOnce(jsonResponse({ appId: "system-default", path: "a.md" }));
  const client = new CodexlyClient({ fetch: fetchMock });
  const task = { taskId: "t 1" };
  await client.readProjectTextFile("temporary", undefined, "a.md", task);
  await client.saveProjectTextFile(
    "temporary",
    undefined,
    { path: "a.md", content: "B", expectedVersion: version },
    task,
  );
  await client.openProject("temporary", undefined, {
    appId: "system-default",
    path: "a.md",
    ...task,
  });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/v1/temporary/files/text?path=a.md&taskId=t+1",
    "/v1/temporary/files/text?taskId=t+1",
    "/v1/temporary/open?taskId=t+1",
  ]);
  for (const [, request] of fetchMock.mock.calls.slice(1))
    expect(request?.body).not.toContain("taskId");
});
