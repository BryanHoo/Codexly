import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { webTargets } from "../.pnpmfile.mjs";

export async function verifyWebAcp(app, tarball, root, archives) {
  const local = `${process.platform}-${process.arch}`;
  const release = process.env.CODEXLY_RELEASE_BUILD === "1";
  if (release) {
    assert.ok(archives, "Missing Web ACP release archives");
    assert.equal(
      readdirSync(archives).filter((file) => file.endsWith(".tgz")).length,
      webTargets.length,
    );
  }
  for (const target of webTargets) {
    const name = `${app.name}-acp-host-${target}`;
    assert.equal(app.optionalDependencies?.[name], app.version, name);
    if (!release && (!archives || target !== local)) continue;
    // 原生 runner 已验证可执行性。汇总后核对实际 npm 包的目标、版本和许可，再允许发布。
    const archive = join(archives, `bryanhu-codexly-acp-host-${target}-${app.version}.tgz`);
    const directory = join(root, "package/node_modules", name);
    mkdirSync(directory, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", directory, "--strip-components=1"]);
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const [platform, arch] = target.split("-");
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, app.version);
    assert.deepEqual(manifest.os, [platform]);
    assert.deepEqual(manifest.cpu, [arch]);
    const binary = statSync(join(directory, platform === "win32" ? "acp-host.exe" : "acp-host"));
    assert.ok(binary.isFile() && binary.size > 0);
    if (platform !== "win32") assert.ok(binary.mode & 0o111);
    if (platform === "linux") assert.deepEqual(manifest.libc, ["glibc"]);
    assert.deepEqual(readdirSync(join(directory, "licenses")).sort(), [
      "Apache-2.0",
      "Codexly-MIT",
    ]);
    for (const file of ["Apache-2.0", "Codexly-MIT"]) {
      assert.ok(readFileSync(join(directory, "licenses", file)).length);
    }
  }
  if (!archives) return;
  execFileSync("tar", ["-xzf", tarball, "-C", root]);
  const dist = join(root, "package/dist");
  const name = `${app.name}-acp-host-${local}`;
  const directory = join(root, "package/node_modules", name);
  const acpHost = join(directory, process.platform === "win32" ? "acp-host.exe" : "acp-host");

  // 发布检查必须运行解包后的宿主，禁止误用工作区产物。
  const contract = spawnSync(process.execPath, ["--test", "tools/acp-host.test.mjs"], {
    stdio: "inherit",
    env: { ...process.env, CODEXLY_COMPILED_ACP_HOST: acpHost },
  });
  assert.equal(contract.status, 0);
  const args = [join(dist, "cli.js"), "start", "--no-open"];
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    XDG_DATA_HOME: root,
    CODEX_HOME: root,
    CODEXLY_STARTUP_UPDATE_APPLIED: "1",
  };
  const server = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(server, "close");
  const output = createInterface({ input: server.stdout, signal: AbortSignal.timeout(15_000) });
  try {
    let origin;
    for await (const line of output) {
      origin = /访问地址: (http:\/\/127\.0\.0\.1:\d+)/u.exec(line)?.[1];
      if (origin) break;
    }
    assert.ok(origin, "Packed CLI did not announce a listening address");
    const response = await fetch(origin + "/v1/acp/registry/progress", {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    assert.ok(Array.isArray((await response.json()).operations));
  } finally {
    if (process.platform === "win32" && server.exitCode === null && server.pid) {
      // Windows 启动器和 Rust 服务是两个进程，退出检查时一并回收。
      spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { timeout: 5000 });
    } else {
      server.kill();
    }
    await closed;
  }

  function expectFailure(reason) {
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 15000,
      env,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(reason), result.stderr);
    assert.ok(!result.stdout.includes("访问地址"));
  }
  // 独立写入损坏样本再替换目录项，避免截断仍由退出中的宿主占用的可执行文件。
  const invalidHost = acpHost + ".invalid";
  writeFileSync(invalidHost, "invalid executable", { mode: 0o700 });
  renameSync(invalidHost, acpHost);
  expectFailure("ACP 宿主未正常响应");
  renameSync(acpHost, acpHost + ".bak");
  expectFailure("ACP 宿主文件缺失");
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  expectFailure("ACP 宿主版本不匹配");
  renameSync(directory, directory + ".bak");
  expectFailure(`缺少或无法读取 ACP 宿主包 ${name}@${app.version}`);
}
