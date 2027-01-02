import { expect, test as base, type APIRequestContext } from "@playwright/test";
import { LAN_PAIRING_CODE, startWorkbenchFixture } from "./lan-access.js";

export { expect };

export const test = base.extend<{
  pair: {
    origin: string;
    id: string;
    remote: string;
    prefix: string;
    route: string;
    stopRemote: () => Promise<void>;
    stopLocal: () => Promise<void>;
  };
}>({
  pair: async ({ request }, use) => {
    const local = await startWorkbenchFixture("local");
    const server = await startWorkbenchFixture("lan");
    try {
      const origin = local.url;
      const url = origin + "/v1/connections";
      const { revision } = (await (await request.get(url)).json()) as { revision: string };
      const result = await request.patch(url, {
        headers: { origin },
        data: {
          revision,
          change: { type: "add", name: "书房 Mac", address: server.url, code: LAN_PAIRING_CODE },
        },
      });
      expect(result.ok(), await result.text()).toBe(true);
      const {
        data: [{ id }],
      } = (await result.json()) as { data: [{ id: string }] };
      await use({
        origin,
        id,
        remote: server.url,
        prefix: url + "/" + id,
        route: origin + "/p/~" + id + "~",
        stopRemote: server.stop,
        stopLocal: local.stop,
      });
    } finally {
      await Promise.all([local.stop(), server.stop()]);
    }
  },
});

export async function createCheckFile(request: APIRequestContext, local: string, origin: string) {
  const files = "/v1/projects/codexly/files/";

  const projects = await request.get(origin + "/v1/projects");
  const {
    data: [
      {
        roots: [{ path: rootPath }],
      },
    ],
  } = (await projects.json()) as { data: [{ roots: [{ path: string }] }] };
  const base = origin + files;
  const result = await request.post(base + "create", {
    headers: { origin: local, "idempotency-key": crypto.randomUUID() },
    params: { rootPath },
    data: { parentPath: null, type: "file", name: "check.txt" },
  });
  expect(result.ok(), await result.text()).toBe(true);
  return async () =>
    (await (
      await request.get(base + "text", { params: { rootPath, path: "check.txt" } })
    ).json()) as { content: string };
}
