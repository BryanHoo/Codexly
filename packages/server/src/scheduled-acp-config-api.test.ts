import { expect, it, vi } from "vitest";
import { createCodexlyServer } from "./app.js";
import { createScheduledTask } from "./scheduled-task-runtime.js";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";
import {
  closeCallbacks,
  createProvider,
  createServerOptions,
  project,
  turnOptions,
} from "./app-all.test-support.js";

async function fixture() {
  const h = createProvider();
  const caps = await h.provider.getCapabilities();
  vi.spyOn(h.provider, "getCapabilities").mockResolvedValue({ ...caps, runtime: "acp" });
  const store = await openRepository(await createWorkspace());
  const saved = await createScheduledTask(
    "saved-plan",
    {
      enabled: true,
      name: "Existing",
      projectId: project.id,
      projectName: project.name,
      prompt: { type: "prompt", text: "scheduled proof", attachments: [], skills: [] },
      messageAttachments: [],
      schedule: { type: "once", atUnixMs: Date.now() + 60000 },
      turnOptions,
    },
    Date.now(),
  );
  await store.replaceScheduledTasks([saved]);
  const list = vi.spyOn(store, "listScheduledTasks");
  const app = await createCodexlyServer(
    createServerOptions(h.provider, {
      localCatalogStore: store,
      scheduledTaskRepository: store,
      submissionRepository: store,
    }),
  );
  closeCallbacks.push(() => app.close());
  return { app, list, saved };
}

it("ACP 启动时不加载旧计划，并关闭旧计划和迁移接口", async () => {
  const { app, list, saved } = await fixture();
  expect(list).not.toHaveBeenCalled();
  const plans = await app.inject("/v1/acp/plans");
  expect(plans.statusCode).toBe(200);
  expect(plans.json()).toEqual({ data: [], nextCursor: null });
  const base = "/v1/scheduled-tasks";
  const config = `${base}/${saved.id}/acp-config`;
  for (const request of [
    { method: "GET", url: base },
    { method: "POST", url: `${base}/${saved.id}/run` },
    { method: "GET", url: config },
    { method: "PUT", url: config },
  ] as const) {
    expect((await app.inject(request)).statusCode).toBe(404);
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${base}/preview`,
        payload: { schedule: saved.schedule },
      })
    ).statusCode,
  ).toBe(200);
  expect(list).not.toHaveBeenCalled();
});
