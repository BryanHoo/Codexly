import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acpBuildTarget } from "./acp-build-target.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
/** 仅构建共享宿主，不改写现有生产资源；智能体由官方目录按需安装。 */
const target = acpBuildTarget(
  process.env.CODEXLY_ACP_TARGET ?? process.env.TAURI_ENV_TARGET_TRIPLE,
);
// Bun AOT 由本机编译器生成机器码，发布任务必须与 Tauri 目标使用同一平台和架构。
if (target.platform !== process.platform || target.arch !== process.arch) {
  throw new Error(
    `ACP AOT requires a matching build host: target ${target.platform}/${target.arch}, host ${process.platform}/${process.arch}`,
  );
}
const suffix = target.platform === "win32" ? ".exe" : "";
const outfile = resolve(process.argv[2] ?? join(root, `.artifacts/acp/acp-host${suffix}`));
await mkdir(dirname(outfile), { recursive: true });
const bun = join(root, "node_modules/bun/bin/bun.exe");
const built = spawnSync(
  bun,
  [
    "compile",
    "packages/provider-acp/src/main.ts",
    "packages/core/src/historical-attachment-worker.js",
    "--root",
    ".",
    // 原生 AOT 保留源模块的目录，Worker 路径相对于历史附件池模块。
    "--define",
    'CODEXLY_COMPILED_ATTACHMENT_WORKER="./historical-attachment-worker.js"',
    "--minify",
    "--external",
    "sharp",
    "--outfile",
    outfile,
  ],
  { cwd: root, stdio: "inherit" },
);
if (built.status !== 0) throw built.error ?? new Error("ACP host compilation failed");
const version = spawnSync(outfile, ["--version"], { encoding: "utf8", timeout: 30_000 });
if (version.status !== 0 || version.stdout.trim() !== "codexly-acp-host/1")
  throw version.error ?? new Error("Compiled ACP host verification failed");
