import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { webTargets } from "../.pnpmfile.mjs";
import { sidecarName } from "./acp-build-target.mjs";
import { verifyAcpRuntime } from "./acp-runtime-layout.mjs";

const { platform, arch } = process;
const target = `${platform}-${arch}`;
if (!webTargets.includes(target)) throw new Error(`Unsupported Web ACP target: ${target}`);
const output = resolve(".artifacts/web-acp");
const { name, version, repository, license } = JSON.parse(await readFile("package.json", "utf8"));

// 桌面已将宿主移到 Tauri sidecar。Linux arm64 没有桌面发布作业，使用同一构建器的完整运行时。
const runtime = process.argv[2] ?? "desktop/src-tauri/resources/runtime";
const sidecar = process.argv[2]
  ? undefined
  : join("desktop/src-tauri/binaries", sidecarName(process, "acp-host"));
const { host } = await verifyAcpRuntime(runtime, process, sidecar);
const binary = platform === "win32" ? "acp-host.exe" : "acp-host";
await mkdir(output, { recursive: true });
await copyFile(sidecar ?? join(runtime, host.path), join(output, binary));
await rm(join(output, "licenses"), { recursive: true, force: true });
await cp(join(runtime, "licenses"), join(output, "licenses"), { recursive: true });
await copyFile("LICENSE", join(output, "LICENSE"));
const protocol = execFileSync(join(output, binary), ["--version"], {
  encoding: "utf8",
  timeout: 30000,
});
if (protocol.trim() !== "codexly-acp-host/1") throw new Error("Web ACP host protocol mismatch");
await writeFile(
  join(output, "package.json"),
  JSON.stringify(
    {
      name: `${name}-acp-host-${target}`,
      version,
      repository,
      license,
      os: [platform],
      cpu: [arch],
      ...(platform === "linux" ? { libc: ["glibc"] } : {}),
      files: [binary, "licenses"],
    },
    null,
    2,
  ) + "\n",
);
