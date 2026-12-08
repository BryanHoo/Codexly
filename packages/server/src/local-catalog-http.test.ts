import { expect, it, vi } from "vitest";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AddProjectResponse, ProjectPage } from "@codexly/protocol";
import { AcpApplicationRuntime } from "@codexly/provider-acp";
import { createCodexlyServer } from "./app.js";
import { LocalProjectRepository } from "./local-project-repository.js";
import { createServerOptions } from "./app-options.test-support.js";
import { createProvider } from "./app-provider.test-support.js";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";

it("adds new projects before the existing order and preserves the order on reload", async () => {
  const root = await createWorkspace();
  const store = await openRepository(root);
  const projectRepository = new LocalProjectRepository(store, store);
  const { provider } = createProvider();
  const app = await createCodexlyServer(createServerOptions(provider, { projectRepository }));
  const add = async (path: string, key: string) => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { roots: [{ path }] },
      headers: { "idempotency-key": key },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<AddProjectResponse>();
  };
  try {
    const firstPath = join(root, "first");
    const secondPath = join(root, "second");
    const newestPath = join(root, "newest");
    await Promise.all([firstPath, secondPath, newestPath].map((path) => mkdir(path)));
    const { project: first } = await add(firstPath, "first");
    const { project: second } = await add(secondPath, "second");
    await projectRepository.reorder([first.id, second.id]);
    const { project: newest, projects } = await add(newestPath, "newest");

    const expectedOrder = [newest.id, first.id, second.id];
    expect(projects.data.map(({ id }) => id)).toEqual(expectedOrder);
    const repeated = await add(firstPath, "first-again");
    expect(repeated.project.id).toBe(first.id);
    expect(repeated.projects.data.map(({ id }) => id)).toEqual(expectedOrder);
    const reloaded = await app.inject({ method: "GET", url: "/v1/projects" });
    expect(reloaded.statusCode, reloaded.body).toBe(200);
    expect(reloaded.json<ProjectPage>().data.map(({ id }) => id)).toEqual(expectedOrder);
  } finally {
    await app.close();
  }
});

it("serves the complete sidebar lifecycle while the execution engine is unavailable", async () => {
  const root = await createWorkspace(),
    store = await openRepository(root);
  await store.catalog("project.put", {
    id: "p",
    name: "项目",
    path: root,
    createdAt: "2026-10-15T00:00:00Z",
  });
  const request = vi.fn(() => Promise.reject(new Error("engine offline")));
  const runtime = new AcpApplicationRuntime(root, store, () => Promise.resolve(undefined), request);
  const provider = runtime.forProject({
    id: "p",
    name: "项目",
    createdAt: "2026-10-15T00:00:00Z",
    roots: [{ id: "root", path: root }],
  });
  const app = await createCodexlyServer({
    ...createServerOptions(provider, {
      projectRepository: new LocalProjectRepository(store, store),
    }),
    provider: runtime,
    acpAgents: runtime.acpAgents,
  });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/v1/projects/p/tasks",
      payload: {},
      headers: { "idempotency-key": "create" },
    });
    expect(created.statusCode, created.body + JSON.stringify(request.mock.calls)).toBe(201);
    const id = created.json<{ task: { id: string } }>().task.id;
    const rename = await app.inject({
      method: "POST",
      url: `/v1/projects/p/tasks/${id}/rename`,
      payload: { title: "自主管理" },
      headers: { "idempotency-key": "rename" },
    });
    expect(rename.statusCode, rename.body).toBe(200);
    const pin = await app.inject({
      method: "PUT",
      url: `/v1/projects/p/tasks/${id}/pin`,
      payload: { pinned: true },
      headers: { "idempotency-key": "pin" },
    });
    expect(pin.statusCode, pin.body).toBe(200);
    const archived = await app.inject({
      method: "POST",
      url: `/v1/projects/p/tasks/${id}/archive`,
      payload: {},
      headers: { "idempotency-key": "archive" },
    });
    expect(archived.statusCode, archived.body).toBe(200);
    const restored = await app.inject({
      method: "POST",
      url: `/v1/projects/p/tasks/${id}/unarchive`,
      payload: {},
      headers: { "idempotency-key": "restore" },
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({ task: { id, title: "自主管理", pinned: true } });
    const removed = await app.inject({
      method: "DELETE",
      url: `/v1/projects/p/tasks/${id}`,
      payload: {},
      headers: { "idempotency-key": "delete" },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await store.catalog("task.read", { id })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await runtime.close();
  }
});
