import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, readFile, mkdtemp, mkdir, readdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acpBuildTarget } from "./acp-build-target.mjs";
import { publishExecutable, runtimeInventory, verifyAcpRuntime } from "./acp-runtime-layout.mjs";

test("重建时保留运行中进程映射的旧文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "binary-stage-"));
  try {
    const binary = join(root, "host");
    const source = join(root, "new");
    const running = join(root, "running");
    await writeFile(binary, "old");
    await link(binary, running);
    await writeFile(source, "new");
    await publishExecutable(source, binary);
    assert.equal(await readFile(binary, "utf8"), "new");
    assert.equal(await readFile(running, "utf8"), "old");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ACP 运行时构建可在短暂文件占用解除后发布已校验的产物", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-runtime-publish-"));
  try {
    const destination = join(root, "runtime");
    const preload = join(root, "rename-once.mjs");
    // 只在构建进程的第一次发布操作注入 EPERM，其余操作继续使用真实文件系统。
    await writeFile(
      preload,
      `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.rename;
fs.rename = async () => {
  fs.rename = rename;
  syncBuiltinESMExports();
  throw Object.assign(new Error("simulated runtime file lock"), { code: "EPERM" });
};
syncBuiltinESMExports();
`,
    );
    const script = fileURLToPath(new URL("./build-acp-runtime.mjs", import.meta.url));
    // 这里会执行真实的 Cargo 发布构建。冷编译和等待构建锁由 CI 作业统一限时，文件占用重试由发布器控制。
    const built = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, script, destination],
      { encoding: "utf8" },
    );
    assert.equal(built.status, 0, built.error?.message ?? built.stderr);
    const target = acpBuildTarget(
      process.env.CODEXLY_ACP_TARGET ?? process.env.TAURI_ENV_TARGET_TRIPLE,
    );
    await verifyAcpRuntime(destination, target);
    assert.deepEqual((await readdir(root)).sort(), ["rename-once.mjs", "runtime"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8 });
  }
});

test(
  "inventory preserves internal relative links and rejects escaping links",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "acp-layout-links-"));
    try {
      await writeFile(join(root, "native"), "binary");
      await symlink("native", join(root, "alias"));
      assert.deepEqual(
        (await runtimeInventory(root)).find((file) => file.path === "alias"),
        { path: "alias", type: "symlink", target: "native" },
      );
      await symlink("../outside", join(root, "escape"));
      await assert.rejects(runtimeInventory(root), /escape/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("verifies target and all packaged bytes before signing", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-runtime-verify-"));
  try {
    await writeFile(join(root, "host"), "binary");
    const manifest = {
      schemaVersion: 1,
      platform: "darwin",
      arch: "arm64",
      host: { path: "host", protocolVersion: 1, sha256: (await runtimeInventory(root))[0].sha256 },
      engines: { codex: { entrypoint: "host" }, "acp-fixture": { entrypoint: "host" } },
      files: await runtimeInventory(root),
    };
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await verifyAcpRuntime(root, { platform: "darwin", arch: "arm64" });
    manifest.host.protocolVersion = 2;
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await assert.rejects(verifyAcpRuntime(root, { platform: "darwin", arch: "arm64" }));
    manifest.host.protocolVersion = 1;
    manifest.host.sha256 = "0".repeat(64);
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await assert.rejects(verifyAcpRuntime(root, { platform: "darwin", arch: "arm64" }));
    manifest.host.sha256 = (await runtimeInventory(root)).find(
      (file) => file.path === "host",
    ).sha256;
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await assert.rejects(verifyAcpRuntime(root, { platform: "win32", arch: "x64" }), /target/);
    await writeFile(join(root, "host"), "changed");
    await assert.rejects(
      verifyAcpRuntime(root, { platform: "darwin", arch: "arm64" }),
      /integrity/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifies a signed sidecar host separately without duplicating it in runtime resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-sidecar-"));
  try {
    const resources = join(root, "runtime");
    await mkdir(resources);
    const sidecar = join(root, "acp-host");
    await writeFile(sidecar, "host");
    await writeFile(join(resources, "codex"), "codex");
    await writeFile(join(resources, "acp-fixture"), "acp-fixture");
    const { sha256 } = await import("./acp-runtime-layout.mjs");
    const manifest = {
      schemaVersion: 1,
      platform: "darwin",
      arch: "arm64",
      host: {
        path: "acp-host",
        placement: "sidecar",
        protocolVersion: 1,
        sha256: await sha256(sidecar),
      },
      engines: { codex: { entrypoint: "codex" }, "acp-fixture": { entrypoint: "acp-fixture" } },
      files: await runtimeInventory(resources),
    };
    await writeFile(join(resources, "manifest.json"), JSON.stringify(manifest));
    await verifyAcpRuntime(resources, { platform: "darwin", arch: "arm64" }, sidecar);
    await assert.rejects(verifyAcpRuntime(resources, { platform: "darwin", arch: "arm64" }));
    await writeFile(sidecar, "damaged");
    await assert.rejects(
      verifyAcpRuntime(resources, { platform: "darwin", arch: "arm64" }, sidecar),
      /digest|integrity/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
