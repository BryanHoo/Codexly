import { spawnSync } from "node:child_process";
import { publishExecutable } from "./acp-runtime-layout.mjs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acpBuildTarget } from "./acp-build-target.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
/** 仅构建共享宿主，不改写现有生产资源；智能体由官方目录按需安装。 */
const target = acpBuildTarget(
  process.env.CODEXLY_ACP_TARGET ?? process.env.TAURI_ENV_TARGET_TRIPLE,
);
// 宿主使用本机 Cargo 编译并实际执行版本探测，发布任务必须与 Tauri 目标使用同一平台和架构。
if (target.platform !== process.platform || target.arch !== process.arch) {
  throw new Error(
    `Rust ACP requires a matching build host: target ${target.platform}/${target.arch}, host ${process.platform}/${process.arch}`,
  );
}
const suffix = target.platform === "win32" ? ".exe" : "";
// 本地 Web 和 Tauri 都携带本次源码生成的 npm 包。仅显式本地构建加入资源，正式构建忽略缓存。
const local = process.argv[2] === "--local-codefree";
const outfile = resolve(
  (local ? undefined : process.argv[2]) ?? join(root, `.artifacts/acp/acp-host${suffix}`),
);
await mkdir(dirname(outfile), { recursive: true });
const env = { ...process.env };
if (local) env.CODEXLY_LOCAL_CODEFREE = "1";
if (env.CODEXLY_RELEASE_BUILD === "1") delete env.CODEXLY_LOCAL_CODEFREE;
const built = spawnSync(
  "cargo",
  ["build", "--locked", "--release", "--manifest-path", "crates/Cargo.toml", "-p", "acp-host"],
  { cwd: root, stdio: "inherit", env },
);
if (built.status !== 0) throw built.error ?? new Error("Rust ACP host compilation failed");
const source = resolve(
  root,
  env.CARGO_TARGET_DIR || "crates/target",
  "release",
  "acp-host" + suffix,
);
if (source !== outfile) await publishExecutable(source, outfile);
const version = spawnSync(outfile, ["--version"], { encoding: "utf8", timeout: 30_000 });
if (version.status !== 0 || version.stdout.trim() !== "codexly-acp-host/1")
  throw version.error ?? new Error("Compiled ACP host verification failed");
