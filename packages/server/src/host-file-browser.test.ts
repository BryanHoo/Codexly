import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  HostFileBrowserError,
  readHostFileDirectory,
  resolveHostAttachment,
} from "./host-file-browser.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

async function createTemporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "codexly-host-file-browser-"));
  temporaryDirectories.push(path);
  return realpath(path);
}

describe("host file browser", () => {
  it("lists real directories and every ordinary file for file attachments", async () => {
    const homePath = await createTemporaryDirectory();
    const outsidePath = await createTemporaryDirectory();
    const filesystemRoots = () => Promise.resolve([]);
    await Promise.all([
      mkdir(join(homePath, ".config")),
      mkdir(join(homePath, "zeta")),
      mkdir(join(homePath, "Alpha")),
      writeFile(join(homePath, ".hidden.png"), "hidden image bytes"),
      writeFile(join(homePath, "README.md"), "# Codexly\n"),
      writeFile(join(homePath, "screen.PNG"), "image bytes"),
      writeFile(join(homePath, "archive.zip"), "archive bytes"),
      symlink(outsidePath, join(homePath, "linked-directory"), "junction"),
      symlink(outsidePath, join(homePath, "linked-file.md"), "junction"),
    ]);

    await expect(
      readHostFileDirectory("image", undefined, { filesystemRoots, homePath }),
    ).resolves.toMatchObject({
      entries: [
        { name: "Alpha", path: join(homePath, "Alpha"), type: "directory" },
        { name: "zeta", path: join(homePath, "zeta"), type: "directory" },
        { name: "screen.PNG", path: join(homePath, "screen.PNG"), type: "file" },
      ],
      parentPath: dirname(homePath),
      path: homePath,
      roots: [],
    });
    await expect(readHostFileDirectory("file", homePath)).resolves.toMatchObject({
      entries: [
        { name: "Alpha", type: "directory" },
        { name: "zeta", type: "directory" },
        { name: "archive.zip", type: "file" },
        { name: "README.md", type: "file" },
      ],
    });
    await expect(
      readHostFileDirectory("image", homePath, { includeHidden: true }),
    ).resolves.toMatchObject({
      entries: [
        { name: ".config", type: "directory" },
        { name: "Alpha", type: "directory" },
        { name: "zeta", type: "directory" },
        { name: ".hidden.png", type: "file" },
        { name: "screen.PNG", type: "file" },
      ],
    });
  });

  it("returns every available Windows drive for attachment browsing", async () => {
    const homePath = await createTemporaryDirectory();
    const filesystemRoots = () =>
      Promise.resolve([
        { name: "C:", path: "C:\\" },
        { name: "D:", path: "D:\\" },
      ]);

    await expect(
      readHostFileDirectory("file", undefined, { filesystemRoots, homePath }),
    ).resolves.toMatchObject({
      roots: [
        { name: "C:", path: "C:\\" },
        { name: "D:", path: "D:\\" },
      ],
    });
  });

  it("resolves arbitrary ordinary files and rejects invalid or symbolic-link targets", async () => {
    const homePath = await createTemporaryDirectory();
    const imagePath = join(homePath, "screen.png");
    const arbitraryPath = join(homePath, "license_4_V009R001C-企业版-180天.dat");
    const linkedPath = join(homePath, "linked.png");
    await writeFile(imagePath, "image bytes");
    await writeFile(arbitraryPath, "license bytes");
    const outsidePath = await createTemporaryDirectory();
    await symlink(outsidePath, linkedPath, "junction");

    const attachment = await resolveHostAttachment("image", imagePath);
    expect(attachment).toMatchObject({
      kind: "image",
      mediaType: "image/png",
      name: "screen.png",
    });
    // 消费返回流，触发 autoClose，避免测试把文件句柄留给 GC。
    for await (const chunk of attachment.content) void chunk;
    const arbitraryAttachment = await resolveHostAttachment("file", arbitraryPath);
    expect(arbitraryAttachment).toMatchObject({
      kind: "file",
      mediaType: "application/octet-stream",
      name: "license_4_V009R001C-企业版-180天.dat",
    });
    for await (const chunk of arbitraryAttachment.content) void chunk;
    await expect(resolveHostAttachment("image", linkedPath)).rejects.toBeInstanceOf(
      HostFileBrowserError,
    );
    await expect(resolveHostAttachment("file", "relative/README.md")).rejects.toMatchObject({
      reason: "invalid-file",
    });
  });
});
