import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acpBuildTarget } from "./acp-build-target.mjs";
test("selects the release target instead of the compiler host architecture", () => {
  assert.deepEqual(acpBuildTarget("x86_64-apple-darwin", "darwin", "arm64"), {
    platform: "darwin",
    arch: "x64",
  });
  assert.deepEqual(acpBuildTarget("x86_64-pc-windows-msvc"), { platform: "win32", arch: "x64" });
  assert.deepEqual(acpBuildTarget("aarch64-unknown-linux-gnu"), {
    platform: "linux",
    arch: "arm64",
  });
  assert.throws(() => acpBuildTarget("universal-apple-darwin"));
});

test("ACP 原生构建提前拒绝不同平台的目标", () => {
  const script = fileURLToPath(new URL("./build-acp-host.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      CODEXLY_ACP_TARGET:
        process.platform === "win32" ? "x86_64-apple-darwin" : "x86_64-pc-windows-msvc",
    },
  });
  assert.equal(result.status, 1, result.error?.message);
  assert.match(result.stderr, /Rust ACP requires a matching build host/);
});
