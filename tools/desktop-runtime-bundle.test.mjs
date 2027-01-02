import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { verifyAcpRuntime } from "./acp-runtime-layout.mjs";

const tauri = fileURLToPath(new URL("../desktop/src-tauri/", import.meta.url));
const runtime = join(tauri, "resources/runtime");
void test("桌面随包签名后台和共享宿主，资源目录只保留清单与许可证", async () => {
  const manifest = JSON.parse(await readFile(join(runtime, "manifest.json"), "utf8"));
  const suffix = manifest.platform === "win32" ? ".exe" : "";
  const triple = `${manifest.arch === "arm64" ? "aarch64" : "x86_64"}-${manifest.platform === "darwin" ? "apple-darwin" : manifest.platform === "win32" ? "pc-windows-msvc" : "unknown-linux-gnu"}`;
  const host = join(tauri, `binaries/acp-host-${triple}${suffix}`);
  const daemon = join(tauri, `binaries/codexly-daemon-${triple}${suffix}`);
  const config = JSON.parse(await readFile(join(tauri, "tauri.conf.json"), "utf8"));
  assert.deepEqual(config.bundle.externalBin, ["binaries/acp-host", "binaries/codexly-daemon"]);
  assert.ok((await stat(daemon)).size > 0);
  await verifyAcpRuntime(runtime, manifest, host);
  assert.equal(manifest.host.placement, "sidecar");
  // 直接核对新安装包的文件清单，防止工作区残留资源让旧原生程序重新进入发布包。
  assert.deepEqual(manifest.engines, {});
  assert.deepEqual((await readdir(runtime)).sort(), ["licenses", "manifest.json"]);
  assert.deepEqual((await readdir(join(runtime, "licenses"))).sort(), [
    "Apache-2.0",
    "Codexly-MIT",
  ]);
  assert.ok((await stat(host)).size > 0);
  if (manifest.platform === process.platform && manifest.arch === process.arch) {
    const server = spawnSync(daemon, ["--version"], { encoding: "utf8", timeout: 15_000 });
    assert.equal(server.status, 0, server.stderr);
    assert.equal(server.stdout.trim(), `Codexly ${config.version}`);
    const result = spawnSync(host, ["--version"], { encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /codexly-acp-host/u);
  }
});

void test("桌面发布独立浏览器站点，只交付可直接使用的前端资源", async () => {
  const config = JSON.parse(await readFile(join(tauri, "tauri.conf.json"), "utf8"));
  assert.equal(config.bundle.resources["resources/web/"], "web/");
  const web = join(tauri, "resources/web");
  const index = await readFile(join(web, "index.html"), "utf8");
  const entry = /src="(\/assets\/[^"]+\.js)"/u.exec(index)?.[1];
  assert.ok(entry);
  for (const ext of ["", ".br", ".gz"]) assert.ok((await stat(join(web, entry + ext))).size > 0);
  assert.ok((await readdir(web)).every((name) => !name.startsWith(".")));
});
