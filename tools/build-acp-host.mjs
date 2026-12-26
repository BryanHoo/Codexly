import { spawnSync } from "node:child_process";
import { publishExecutable } from "./acp-runtime-layout.mjs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
// 在获取宿主的 Cargo 构建锁前打包 Rust 适配器，避免 build.rs 嵌套调用同一工作区。
const staging =
  env.CODEXLY_LOCAL_CODEFREE === "1" ? await mkdtemp(join(tmpdir(), "codefree-acp-")) : undefined;
try {
  if (staging) {
    env.CODEXLY_CODEFREE_ARCHIVE = join(staging, "agent.tgz");
    const args = [
      "--filter",
      "@bryanhu/codefree-o-acp",
      "pack",
      "--out",
      env.CODEXLY_CODEFREE_ARCHIVE,
    ];
    const pack = env.npm_execpath
      ? spawnSync(process.execPath, [env.npm_execpath, ...args], {
          cwd: root,
          stdio: "inherit",
          env,
        })
      : spawnSync("pnpm", args, { cwd: root, stdio: "inherit", env });
    if (pack.status !== 0) throw pack.error ?? new Error("CodeFree O ACP 打包失败");
  }
  const built = spawnSync(
    "cargo",
    ["build", "--locked", "--release", "--manifest-path", "crates/Cargo.toml", "-p", "acp-host"],
    { cwd: root, stdio: "inherit", env },
  );
  if (built.status !== 0) throw built.error ?? new Error("Rust ACP host compilation failed");
} finally {
  if (staging) await rm(staging, { recursive: true, force: true });
}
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
