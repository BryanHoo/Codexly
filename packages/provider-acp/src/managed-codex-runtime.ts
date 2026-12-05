import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export const CODEX_ACP_PACKAGE = "@agentclientprotocol/codex-acp";

export function isManagedCodexEntry(directory: string, entry: string | undefined): entry is string {
  return (
    !!entry &&
    isAbsolute(entry) &&
    relative(directory, entry).startsWith(join("node_modules", CODEX_ACP_PACKAGE) + sep)
  );
}

async function executable(path: string) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw error;
  }
}

export async function isManagedCodexComplete(directory: string, entry: string): Promise<boolean> {
  try {
    if (!(await stat(entry)).isFile()) return false;
    const cli = createRequire(await realpath(entry)).resolve("@openai/codex/package.json");
    const platform = process.platform;
    const arch = process.arch;
    const native = createRequire(cli).resolve(`@openai/codex-${platform}-${arch}/package.json`);
    // 按适配器自身的 npm 查找顺序定位配套版本，拒绝把上层或全局安装当成私有运行时。
    const root = await realpath(directory);
    const modules = "node_modules" + sep;
    if (![cli, native].every((path) => relative(root, path).startsWith(modules))) return false;
    const { version } = JSON.parse(await readFile(cli, "utf8")) as { version?: string };
    const legacy =
      typeof version === "string" &&
      version.startsWith("0.") &&
      Number(version.split(".")[1]) < 144;
    const targetArch = arch === "arm64" ? "aarch64" : "x86_64";
    const targetOS =
      platform === "linux"
        ? "unknown-linux-musl"
        : platform === "win32"
          ? "pc-windows-msvc"
          : "apple-darwin";
    const suffix = platform === "win32" ? ".exe" : "";
    const vendor = join(dirname(native), "vendor", `${targetArch}-${targetOS}`);
    const bin = join(vendor, "bin");
    const main = `codex${suffix}`;
    // 旧版 npm 分发使用 vendor/<target>/codex/codex，尚未引入独立辅助进程。
    if (legacy)
      return (await executable(join(bin, main))) || (await executable(join(vendor, "codex", main)));
    if (!(await executable(join(bin, main)))) return false;
    const host = `codex-code-mode-host${suffix}`;
    return (
      (await executable(join(bin, host))) ||
      (await executable(join(vendor, "codex-resources", host)))
    );
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      ["ENOENT", "ENOTDIR", "MODULE_NOT_FOUND"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return false;
    throw error;
  }
}
