import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const command = "push_project_commits";
const permission = "allow-push-project-commits";

void test("Git writes cannot bypass the shared SDK via a native command", () => {
  for(const file of ["src-tauri/src/lib.rs","src-tauri/build.rs"]){
    assert.ok(!read(file).includes(command),file);
  }
});

void test("auxiliary windows never inherit workbench permissions", () => {
  const main = JSON.parse(read("src-tauri/capabilities/default.json"));
  assert.deepEqual(main.windows, ["main"]);
  assert.ok(main.permissions.includes("main-window-commands"));
  const sets = read("src-tauri/permissions/window-command-sets.toml").split("[[set]]").slice(1);
  assert.ok(sets.some((set) => set.includes('identifier = "main-window-commands"')));
  // RPC 内的路径限制另由 Rust 窗口授权测试覆盖。
  for (const set of sets) {
    assert.ok(!set.includes(permission));
  }
  for (const name of ["project-file", "desktop-pet"]) {
    const auxiliary = JSON.parse(read(`src-tauri/capabilities/${name}.json`));
    assert.ok(!auxiliary.permissions.includes("main-window-commands"), name);
    assert.ok(!auxiliary.permissions.includes(permission), name);
  }
});
