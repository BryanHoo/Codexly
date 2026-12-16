import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRustWebServer } from "./rust-web-server.js";

async function launch(root: string) {
  const directory = await mkdtemp(join(tmpdir(), "codexly-directories-"));
  directories.push(directory);
  const server = createRustWebServer(
    { staticRoot: join(directory, "web"), workspaceRoots: [root] },
    directory,
  );
  const origin = await server.listen({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  return async (name: string, key: string, parentPath = root) =>
    fetch(origin + "/v1/project-directories", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ parentPath, name }),
    });
}
const servers: ReturnType<typeof createRustWebServer>[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("create project directory", () => {
  it("rejects creation outside configured workspace roots", async () => {
    const parentPath = await mkdtemp(join(tmpdir(), "codexly-outside-"));
    const workspace = await mkdtemp(join(tmpdir(), "codexly-workspace-"));
    directories.push(parentPath, workspace);
    const create = await launch(workspace);
    const response = await create("demo", "outside-root", parentPath);
    expect(response.status).toBe(400);
    await expect(stat(join(parentPath, "demo"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("creates one child, replays the request, and distinguishes existing directories and files", async () => {
    const parentPath = await mkdtemp(join(tmpdir(), "codexly-create-"));
    directories.push(parentPath);
    const create = await launch(parentPath);
    const first = await create("new-project", "create-child");
    expect(first.status).toBe(200);
    const created: unknown = await first.json();
    expect(created).toMatchObject({ status: "created" });
    expect((await stat(join(parentPath, "new-project"))).isDirectory()).toBe(true);
    expect(await (await create("new-project", "create-child")).json()).toEqual(created);
    expect(await (await create("new-project", "existing")).json()).toMatchObject({
      status: "exists-directory",
    });
    await writeFile(join(parentPath, "file"), "keep");
    expect(await (await create("file", "file")).json()).toMatchObject({ status: "exists-file" });
    expect(await readFile(join(parentPath, "file"), "utf8")).toBe("keep");
    for (const name of ["..", "../escape", "a/b", "a\\b", "", " ", "CON", "trailing."]) {
      const response = await create(name, "invalid-" + name);
      expect(response.status, name).toBe(400);
    }
  });
});
