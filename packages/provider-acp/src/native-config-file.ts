import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AcpSettingsStore } from "./settings-store.js";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export async function replaceNativeConfig(
  store: AcpSettingsStore,
  directory: string,
  name: string,
  content: string,
  text: string,
) {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error("原生配置过大");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const temp = path + "." + randomUUID() + ".tmp";
  const release = await store.leases?.acquire("native-config:" + path);
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    // 校验后原子替换。并发编辑或符号链接不能被静默覆盖。
    const info = await lstat(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if ((info && !info.isFile()) || (info ? await readFile(path, "utf8") : "") !== content)
      throw new Error("原生配置已更改，请重新检测");
    await rename(temp, path);
  } finally {
    try {
      await rm(temp, { force: true });
    } finally {
      await release?.();
    }
  }
}
