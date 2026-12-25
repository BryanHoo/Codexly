import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  copyFile,
  rm,
  lstat,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
} from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";

export async function renameRuntimePath(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      // Windows 上刚编译或执行的宿主可能仍被短暂占用。只重试可能来自占用的错误，保持原子重命名。
      if (attempt === 8 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
      await setTimeout((attempt + 1) * 100);
    }
  }
}

// 正在运行的 Web 服务和宿主仍映射旧文件。原地覆盖会让 macOS 拒绝启动替换后的程序。
export async function publishExecutable(source, destination) {
  const stage = destination + ".stage-" + randomUUID();
  try {
    await copyFile(source, stage);
    await renameRuntimePath(stage, destination);
  } finally {
    await rm(stage, { force: true });
  }
}

function localPath(value) {
  if (
    typeof value !== "string" ||
    !value ||
    isAbsolute(value) ||
    value.includes("\\") ||
    /^[a-z]:/iu.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Invalid runtime relative path");
  return value;
}
export async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
/** 摘要逐文件流式计算；保留内部相对符号链接，但拒绝资源目录逃逸。 */
export async function runtimeInventory(directory) {
  const root = await realpath(directory),
    entries = [];
  async function visit(path, prefix) {
    for (const name of (await readdir(path)).sort()) {
      const full = join(path, name),
        child = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(full);
      if (info.isDirectory()) await visit(full, child);
      else if (info.isSymbolicLink()) {
        const target = await readlink(full);
        const targetPath = resolve(path, target),
          boundary = relative(root, targetPath);
        if (
          isAbsolute(target) ||
          boundary === ".." ||
          boundary.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
          isAbsolute(boundary)
        )
          throw new Error("Runtime symlink escape");
        // 跟随整个链接链再次核对边界，防止两条合法文本链接组合后逃逸。
        const canonical = relative(root, await realpath(full));
        if (
          canonical === ".." ||
          canonical.startsWith("../") ||
          canonical.startsWith("..\\") ||
          isAbsolute(canonical)
        )
          throw new Error("Runtime symlink escape");
        entries.push({ path: child, type: "symlink", target });
      } else if (info.isFile())
        entries.push({ path: child, type: "file", size: info.size, sha256: await sha256(full) });
      else throw new Error("Unsupported runtime file type");
    }
  }
  await visit(root, "");
  return entries;
}
/** 签名前核对完整布局与字节；签名可能改写二进制，安装后的校验不能复用原始摘要。 */
export async function verifyAcpRuntime(directory, target, sidecar) {
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  if (
    manifest.schemaVersion !== 1 ||
    manifest.platform !== target.platform ||
    manifest.arch !== target.arch ||
    manifest.host?.protocolVersion !== 1
  )
    throw new Error("ACP runtime target mismatch");
  const hostPath = localPath(manifest.host.path);
  if (manifest.host.placement !== undefined && manifest.host.placement !== "sidecar")
    throw new Error("Invalid ACP host placement");
  const executables = [
    ...(manifest.host.placement === "sidecar" ? [] : [hostPath]),
    ...Object.values(manifest.engines ?? {}).map((engine) => localPath(engine.entrypoint)),
  ];
  const files = (await runtimeInventory(directory)).filter(
    (entry) => entry.path !== "manifest.json",
  );
  if (!isDeepStrictEqual(files, manifest.files)) throw new Error("ACP runtime integrity mismatch");
  const hostDigest =
    manifest.host.placement === "sidecar"
      ? sidecar && (await lstat(sidecar)).isFile()
        ? await sha256(sidecar)
        : undefined
      : files.find((file) => file.path === hostPath)?.sha256;
  if (hostDigest !== manifest.host.sha256) throw new Error("ACP host digest mismatch");
  for (const path of executables)
    if (!files.some((file) => file.path === path && file.type === "file"))
      throw new Error("ACP runtime executable missing");
  return manifest;
}
