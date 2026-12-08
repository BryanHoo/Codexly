import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ProjectDirectoryBrowserError,
  readProjectDirectory,
  resolveProjectDirectory,
} from "./project-directory-browser.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function createTemporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "codexly-directory-browser-"));
  temporaryDirectories.push(path);
  return realpath(path);
}

describe("project directory browser", () => {
  it("restricts browsing and selection to configured workspace roots", async () => {
    const workspace = await createTemporaryDirectory();
    const childPath = join(workspace, "project");
    const outside = await createTemporaryDirectory();
    await mkdir(childPath);

    await expect(
      readProjectDirectory(undefined, { workspaceRoots: [workspace] }),
    ).resolves.toMatchObject({
      parentPath: null,
      path: await realpath(workspace),
      roots: [{ name: basename(workspace), path: await realpath(workspace) }],
    });
    await expect(resolveProjectDirectory(childPath, { workspaceRoots: [workspace] })).resolves.toBe(
      await realpath(childPath),
    );
    await expect(
      resolveProjectDirectory(outside, { workspaceRoots: [workspace] }),
    ).rejects.toMatchObject({ reason: "invalid-directory" });
  });

  it("rejects a workspace symlink that resolves outside the configured root", async () => {
    const workspace = await createTemporaryDirectory();
    const outside = await createTemporaryDirectory();
    const linkPath = join(workspace, "outside-link");
    await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

    await expect(
      resolveProjectDirectory(linkPath, { workspaceRoots: [workspace] }),
    ).rejects.toMatchObject({ reason: "invalid-directory" });
  });

  it("starts from the provided home directory and lists only direct real directories", async () => {
    const homePath = await createTemporaryDirectory();
    const outsidePath = await createTemporaryDirectory();
    const filesystemRoots = () => Promise.resolve([]);
    await Promise.all([
      mkdir(join(homePath, "zeta")),
      mkdir(join(homePath, "Alpha")),
      mkdir(join(homePath, ".hidden")),
      writeFile(join(homePath, "README.md"), "# ignored\n"),
      symlink(outsidePath, join(homePath, "linked-directory"), "junction"),
    ]);

    await expect(
      readProjectDirectory(undefined, { filesystemRoots, homePath }),
    ).resolves.toMatchObject({
      entries: [
        { name: "Alpha", path: join(homePath, "Alpha") },
        { name: "zeta", path: join(homePath, "zeta") },
      ],
      parentPath: dirname(homePath),
      path: homePath,
      roots: [],
    });
    await expect(
      readProjectDirectory(undefined, { filesystemRoots, homePath, includeHidden: true }),
    ).resolves.toMatchObject({
      entries: [
        { name: ".hidden", path: join(homePath, ".hidden") },
        { name: "Alpha", path: join(homePath, "Alpha") },
        { name: "zeta", path: join(homePath, "zeta") },
      ],
      parentPath: dirname(homePath),
      path: homePath,
      roots: [],
    });
  });

  it("returns every available Windows drive for switching filesystem roots", async () => {
    const homePath = await createTemporaryDirectory();
    const filesystemRoots = () =>
      Promise.resolve([
        { name: "C:", path: "C:\\" },
        { name: "D:", path: "D:\\" },
      ]);

    await expect(
      readProjectDirectory(undefined, { filesystemRoots, homePath }),
    ).resolves.toMatchObject({
      roots: [
        { name: "C:", path: "C:\\" },
        { name: "D:", path: "D:\\" },
      ],
    });
  });

  it("normalizes a selected directory and rejects relative or non-directory paths", async () => {
    const homePath = await createTemporaryDirectory();
    const childPath = join(homePath, "child");
    const filePath = join(homePath, "file.txt");
    await mkdir(childPath);
    await writeFile(filePath, "not a directory\n");

    await expect(resolveProjectDirectory(childPath)).resolves.toBe(await realpath(childPath));
    await expect(resolveProjectDirectory("relative/project")).rejects.toBeInstanceOf(
      ProjectDirectoryBrowserError,
    );
    await expect(resolveProjectDirectory(filePath)).rejects.toMatchObject({
      reason: "invalid-directory",
    });
  });
});
