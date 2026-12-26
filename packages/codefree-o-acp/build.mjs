import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const binaries = process.env.CODEXLY_CODEFREE_BINARIES;
const target = process.platform + "-" + process.arch + (process.platform === "win32" ? ".exe" : "");
// 本地只打包当前架构。联合发布逐个复制清单内的原生产物，缺失任一平台都中止发布。
const targets = binaries
  ? ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64.exe", "win32-arm64.exe"]
  : [target];
if (!binaries) {
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      "crates/Cargo.toml",
      "-p",
      "codefree-o-acp",
    ],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
}
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
copyFileSync("cli.js", "dist/cli.js");
chmodSync("dist/cli.js", 0o755);
for (const platform of targets) {
  const name = "codefree-o-acp-" + platform;
  const source = binaries
    ? join(binaries, name)
    : resolve(
        root,
        process.env.CARGO_TARGET_DIR || "crates/target",
        "release",
        "codefree-o-acp" + (platform.endsWith(".exe") ? ".exe" : ""),
      );
  const dest = join("dist", name);
  copyFileSync(source, dest);
  chmodSync(dest, 0o755);
}
