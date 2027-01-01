import { createRustWebServer } from "../src/rust-web-server.js";
import { CodexlyClient } from "@codexly/client";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("原目录改名后只能关联空闲的工作区路径，保留原项目", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codexly-relink-"));
  const root = join(directory, "workspace");
  const old = join(root, "old");
  const target = join(root, "renamed");
  const taken = join(root, "taken");
  await mkdir(old, { recursive: true });
  await mkdir(taken);
  const server = createRustWebServer(
    { staticRoot: join(directory, "web"), workspaceRoots: [root] },
    directory,
  );
  try {
    const client = new CodexlyClient({
      baseUrl: await server.listen({ host: "127.0.0.1", port: 0 }),
    });
    const { project } = await client.addProject([old]);
    const { project: other } = await client.addProject([taken]);
    const relink = (path: string) => client.addProject([path], { relinkProjectId: project.id });
    await rename(old, target);
    expect((await client.listProjects()).data[1]?.roots[0]?.missing).toBe(true);
    await expect(relink(directory)).rejects.toMatchObject({ status: 400 });
    await expect(relink(taken)).rejects.toMatchObject({ status: 409, code: "PROJECT_PATH_IN_USE" });
    const linked = await relink(target);
    expect(linked.project).toMatchObject({
      id: project.id,
      name: project.name,
      roots: [{ path: await realpath(target) }],
    });
    expect((await client.listProjects()).data).toEqual([other, linked.project]);

    // 原目录仍在时，菜单也能重新关联，且不会移动或删除磁盘上的文件夹。
    await mkdir(old);
    await expect(relink(target)).rejects.toMatchObject({
      status: 409,
      code: "PROJECT_PATH_IN_USE",
    });
    await expect(relink(taken)).rejects.toMatchObject({ status: 409, code: "PROJECT_PATH_IN_USE" });
    // 旧弹窗仍指向最初的目录，不能覆盖另一端重新关联后的项目或永久删除其历史。
    const stale = { expectedProject: project };
    for (const act of [
      () => client.renameProject(project.id, "旧窗口", stale),
      () => client.addProject([old], { relinkProjectId: project.id, ...stale }),
      () => client.removeProject(project.id, { permanent: true, ...stale }),
    ]) {
      await expect(act()).rejects.toMatchObject({ status: 409, code: "PROJECT_ROOT_CHANGED" });
    }
    expect((await relink(old)).project).toEqual(project);
    const [a, b] = await Promise.allSettled([
      client.renameProject(project.id, "名称甲", stale),
      client.renameProject(project.id, "名称乙", stale),
    ]);
    const changed = { status: 409, code: "PROJECT_NAME_CHANGED" };
    expect([a, b].filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(a.status === "rejected" ? a : b).toMatchObject({ reason: changed });
    await expect(
      client.removeProject(project.id, { permanent: true, ...stale }),
    ).rejects.toMatchObject(changed);
    const updated = (await client.listProjects()).data[1];
    expect(updated?.name).toBe(a.status === "fulfilled" ? "名称甲" : "名称乙");
    expect(await realpath(target)).toBe(linked.project.roots[0]?.path);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
