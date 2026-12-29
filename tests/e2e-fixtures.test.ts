import { CodexlyClient } from "@codexly/client";
import type { Route } from "@playwright/test";
import { expect, it } from "vitest";

import { projects } from "./e2e/fixtures/app-shell-data.js";
import { createAppShellApiState } from "./e2e/fixtures/app-shell-api-state.js";
import { handleAppShellTaskRoute } from "./e2e/fixtures/app-shell-api-task.js";

it("keeps the shared browser project fixtures valid at the client protocol boundary", async () => {
  const client = new CodexlyClient({
    fetch: () => Promise.resolve(Response.json({ data: projects, nextCursor: null })),
  });

  await expect(client.listProjects()).resolves.toEqual({ data: projects, nextCursor: null });
});

it("provides an empty memory summary for mocked browser tasks", async () => {
  let payload: unknown;
  const route = {
    request: () => ({
      url: () => "http://localhost/v1/projects/codexly/tasks/task-1/memory",
      method: () => "GET",
    }),
    fulfill: (options: { json: unknown }) => {
      payload = options.json;
      return Promise.resolve();
    },
  } as unknown as Route;
  expect(await handleAppShellTaskRoute(route, createAppShellApiState({}))).toBe(true);
  const client = new CodexlyClient({ fetch: () => Promise.resolve(Response.json(payload)) });
  await expect(client.readThreadMemory("codexly", "task-1")).resolves.toEqual({
    status: "ready",
    summary: null,
  });
});
