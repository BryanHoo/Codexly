import type { SavedPromptsRequest } from "@codexly/protocol";
import { expect, test } from "vitest";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";

test("shares prompt mutations across connections and imports legacy records only once", async () => {
  const root = await createWorkspace();
  const web = await openRepository(root);
  const desktop = await openRepository(root);
  const prompt = { id: "legacy", name: "检查", content: "检查代码" };
  const sync = (store: typeof web, input: SavedPromptsRequest) =>
    store.catalog("prompts.sync", input);
  expect(await sync(web, { action: "import", prompts: [prompt] })).toEqual([prompt]);
  expect(
    await sync(desktop, { action: "save", prompt: { ...prompt, content: "桌面修改" } }),
  ).toEqual([{ ...prompt, content: "桌面修改" }]);
  expect(await sync(web, { action: "list" })).toEqual([{ ...prompt, content: "桌面修改" }]);
  await sync(web, { action: "remove", id: prompt.id });
  expect(await sync(desktop, { action: "import", prompts: [prompt] })).toEqual([]);
  await sync(web, { action: "save", prompt: { ...prompt, id: "new" } });
  await expect(
    sync(desktop, { action: "save", prompt: { ...prompt, id: "duplicate" } }),
  ).rejects.toThrow("duplicate");
});

test("atomically removes project prompts across connections while preserving global prompts", async () => {
  const root = await createWorkspace();
  const web = await openRepository(root);
  const desktop = await openRepository(root);
  await web.catalog("project.put", {
    id: "p",
    name: "项目",
    path: root,
    createdAt: "2026-11-03T00:00:00Z",
  });
  const prompt = { id: "global", name: "检查", content: "全局正文" };
  await web.catalog("prompts.sync", { action: "save", prompt });
  await desktop.catalog("prompts.sync", {
    action: "save",
    prompt: { ...prompt, id: "scoped", projectId: "p" },
  });
  await web.catalog("project.remove", { id: "p" });
  expect(await desktop.catalog("project.read", { id: "p" })).toBeNull();
  const restored = await desktop.catalog("project.register", {
    id: "new",
    name: "新名称",
    path: root,
    createdAt: "2026-11-04T00:00:00Z",
  });
  expect(restored).toMatchObject({ id: "p", name: "项目" });
  expect(await web.catalog("prompts.sync", { action: "list" })).toHaveLength(2);
  await web.catalog("project.remove", { id: "p", permanent: true });
  expect(await desktop.catalog("prompts.sync", { action: "list" })).toEqual([prompt]);
});
