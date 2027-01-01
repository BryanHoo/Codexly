import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute, relative } from "node:path";
import {readFileSync,readdirSync} from "node:fs";
import {test} from "node:test";

const read=(path)=>readFileSync(new URL(path,import.meta.url),"utf8");

void test("桌面进程不再直接打开任务库、启动智能体或调度计划",()=>{
  const root="../src-tauri/src/application";
  for(const file of readdirSync(new URL(root,import.meta.url),{recursive:true})){
    if(!file.endsWith(".rs")) continue;
    assert.doesNotMatch(read(root+"/"+file), /LocalCatalog::|rusqlite::|AcpPlanRuntime|acp_transport::|acp_link::|codex_connection\(/u,file);
  }
  const lib=read("../src-tauri/src/lib.rs");
  assert.match(lib,/daemon::connect/u);
  assert.doesNotMatch(lib,/prepare_sidecar|preview_scheduled_task|create_acp_task|connect_runtime/u);
});

void test("终端与工作区使用同一后台目录授权",()=>{
  const terminal=read("../src-tauri/src/application/terminal_commands.rs");
  assert.match(terminal,/\/v1\/system\/terminal-root/u);
  const handler=read("../../crates/web-server/src/native.rs");
  assert.match(handler,/workspace::authorized_root/u);
});

void test("桌面生产依赖不包含智能体宿主、业务服务、SQLite 和任务调度", () => {
  // 桌面测试可以直接验证偏好落盘。正式应用和共享库只能通过后台访问业务能力。
  for (const path of ["../src-tauri/Cargo.toml", "../../crates/daemon-client/Cargo.toml", "../../crates/shared/Cargo.toml"]) {
    const production = read(path).split(/(?=^\[)/mu)
      .filter((section) => !section.startsWith("[dev-dependencies]")).join("");
    assert.doesNotMatch(production, /^(?:acp-host|codexly-(?:service|web-server)|rusqlite|rrule)\s*=/mu, path);
  }
});

void test("独立后端的本机依赖都能在 crates 目录内解析", () => {
  // 包括当前平台未参与编译的条件依赖，防止构建后台又需要检出桌面工程。
  const metadata = JSON.parse(execFileSync(
    "cargo", ["metadata", "--locked", "--format-version=1", "--no-deps"],
    { cwd: new URL("../../crates/", import.meta.url), encoding: "utf8" },
  ));
  for (const pkg of metadata.packages) {
    for (const dep of pkg.dependencies) {
      if (!dep.path) continue;
      const path = relative(metadata.workspace_root, dep.path);
      assert.ok(!isAbsolute(path) && !path.startsWith(".."), pkg.name + " → " + path);
    }
  }
});
