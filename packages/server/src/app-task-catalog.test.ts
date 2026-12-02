import { expect, test } from "vitest";
import { createHarness, task } from "./app-all.test-support.js";

test("passes Agent filters and cursor to project task queries", async () => {
  const { app, listTasks } = await createHarness();
  const engines = "codex,acp-antigravity-acp";
  const page = await app.inject(
    `/v1/projects/codexly/tasks?limit=5&cursor=next&engines=${engines}`,
  );
  expect(page.statusCode).toBe(200);
  expect(listTasks).toHaveBeenLastCalledWith({
    cursor: "next",
    limit: 5,
    providers: ["codex", "acp-antigravity-acp"],
  });
  expect((await app.inject("/v1/projects/codexly/tasks?engines=bogus")).statusCode).toBe(400);
  const temporary = await app.inject("/v1/temporary/tasks?limit=5&engines=codex");
  expect(temporary.statusCode).toBe(200);
  expect(listTasks).toHaveBeenLastCalledWith({ limit: 5, providers: ["codex"] });
  listTasks.mockResolvedValueOnce({ data: [task], nextCursor: null });
  const catalog = await app.inject(`/v1/projects/codexly/tasks/catalog?engines=${engines}`);
  expect(catalog.statusCode).toBe(200);
  expect(listTasks).toHaveBeenLastCalledWith({
    limit: 100,
    providers: ["codex", "acp-antigravity-acp"],
  });
});

test("serves a complete pinned catalog through one request", async () => {
  const { app, listTasks } = await createHarness();
  listTasks
    .mockResolvedValueOnce({ data: [task], nextCursor: "next" })
    .mockResolvedValueOnce({ data: [task, { ...task, id: "second" }], nextCursor: null });
  const response = await app.inject("/v1/projects/codexly/tasks/catalog?pinned=true");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ data: [task, { ...task, id: "second" }] });
  expect(listTasks).toHaveBeenNthCalledWith(2, { limit: 100, pinnedOnly: true, cursor: "next" });
});

test("returns an error for incomplete catalogs and missing projects", async () => {
  const { app, listTasks } = await createHarness();
  listTasks.mockResolvedValue({ data: [task], nextCursor: "repeat" });
  expect(
    (await app.inject("/v1/projects/codexly/tasks/catalog")).statusCode,
  ).toBeGreaterThanOrEqual(500);
  expect((await app.inject("/v1/projects/missing/tasks/catalog")).statusCode).toBe(404);
});
