import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 每次运行独占构建副本，测试期间工作区重建也不会移除浏览器正在请求的资源。 */
export default async function prepareE2e() {
  const artifacts = fileURLToPath(new URL("../.artifacts", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  const runDirectory = await mkdtemp(join(artifacts, "e2e-"));
  const cleanup = () => rm(runDirectory, { recursive: true, force: true });
  try {
    await cp(new URL("../dist", import.meta.url), join(runDirectory, "dist"), { recursive: true });
    await cp(new URL("../.test-dist", import.meta.url), join(runDirectory, "dist"), {
      recursive: true,
    });
    // 只给隔离的浏览器测试副本加入取消探针，发行二进制不编译该路由。
    // 宿主从 .artifacts 复制，避免重建整个工作区时覆盖 Windows 上正在运行的调试宿主。
    execFileSync(
      "cargo",
      [
        "build",
        "--manifest-path",
        "crates/Cargo.toml",
        "--locked",
        "-p",
        "codexly-web-server",
        "--features",
        "e2e",
      ],
      { stdio: "inherit" },
    );
    execFileSync(
      "cargo",
      ["build", "--manifest-path", "crates/Cargo.toml", "--locked", "--example", "seed_workspace"],
      { stdio: "inherit" },
    );
    const seed = process.platform === "win32" ? "seed_workspace.exe" : "seed_workspace";
    await cp(join("crates", "target", "debug", "examples", seed), join(runDirectory, "dist", seed));
    const binary = process.platform === "win32" ? "codexly-web-server.exe" : "codexly-web-server";
    await cp(
      join("crates", "target", "debug", binary),
      join(
        runDirectory,
        "dist",
        `codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
      ),
    );
    const host = process.platform === "win32" ? "acp-host.exe" : "acp-host";
    await cp(join(".artifacts", "acp", host), join(runDirectory, "dist", host));
    await cp("tests/fixtures/fake-acp-agent.mjs", join(runDirectory, "dist/fake-acp-agent.mjs"));
    // Playwright 将全局准备阶段设置的路径传给各 worker，LAN 夹具也使用同一份构建。
    process.env["CODEXLY_E2E_RUN_DIRECTORY"] = runDirectory;
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
