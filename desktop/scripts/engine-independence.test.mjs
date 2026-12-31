import assert from "node:assert/strict";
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
