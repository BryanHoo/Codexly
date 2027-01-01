import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const strings = (text) => [...text.matchAll(/"([^"\r\n]+)"/gu)].map((match) => match[1]);
const tables = (text, kind) => text.split(`[[${kind}]]`).slice(1).map((entry) => entry.split("[[")[0]);
const identifier = (table) => table.match(/^identifier\s*=\s*"([^"]+)"/mu)?.[1];
const array = (table, key) => strings(table.match(new RegExp(`^${key.replaceAll(".", "\\.")}\\s*=\\s*\\[([^\\]]*)\\]`, "mu"))?.[1] ?? "");

// 对照源码清单而非上次构建产物，保证未执行 Cargo 构建时也能发现新命令漏配。
const handler = read("src-tauri/src/lib.rs").split("tauri::generate_handler![")[1].split("])")[0];
const handlers = new Map(handler.split(",").filter((entry) => entry.trim()).map((entry) => [
  entry.match(/(\w+)\s*$/u)?.[1], /#\[cfg\(feature = "webview-tests"\)\]/u.test(entry),
]));
const manifest = new Set(strings(read("src-tauri/build.rs").split(".commands(&[")[1].split("]);")[0]));
const permissions = new Map([...manifest].map((command) => [`allow-${command.replaceAll("_", "-")}`, [command]]));
const sets = new Map();
for (const name of readdirSync(new URL("src-tauri/permissions/", root)).filter((name) => name.endsWith(".toml"))) {
  const content = read(`src-tauri/permissions/${name}`).replace(/^\s*#.*$/gmu, "");
  for (const table of tables(content, "permission")) permissions.set(identifier(table), array(table, "commands.allow"));
  for (const table of tables(content, "set")) sets.set(identifier(table), array(table, "permissions"));
}
const capabilities = readdirSync(new URL("src-tauri/capabilities/", root)).filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(read(`src-tauri/capabilities/${name}`)));

function expand(entries, seen = new Set()) {
  return entries.flatMap((entry) => {
    const id = typeof entry === "string" ? entry : entry.identifier;
    assert.ok(!seen.has(id), `cyclic permission set: ${id}`);
    if (sets.has(id)) return expand(sets.get(id), new Set([...seen, id]));
    assert.ok(permissions.has(id) || id.includes(":"), `undefined permission: ${id}`);
    return permissions.get(id) ?? [];
  });
}

function allowedByWindow(label) {
  return new Set(capabilities.filter((capability) => capability.windows.some((pattern) =>
    new RegExp(`^${pattern.replaceAll("*", ".*")}$`, "u").test(label),
  )).flatMap((capability) => expand(capability.permissions)));
}

function sourceFiles(directory) {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(path) : /\.tsx?$/u.test(path) && !/\.test\./u.test(path) ? [path] : [];
  });
}

function literalCommands(node) {
  if (ts.isStringLiteral(node)) return [node.text];
  if (ts.isConditionalExpression(node)) return [...literalCommands(node.whenTrue), ...literalCommands(node.whenFalse)];
  return [];
}

function frontendCommands() {
  // 使用语法树读取 IPC 字面量及条件分支，避免把注释和普通字符串误当成调用。
  const calls = [];
  const wrappers = new Set(["invoke", "tauriInvoke", "nativeInvoke"]);
  for (const path of sourceFiles("src")) {
    const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text
          : ts.isIdentifier(node.expression) ? node.expression.text : "";
        const argument = node.arguments[0];
        if (argument && wrappers.has(name)) {
          calls.push(...literalCommands(argument).map((command) => ({ path, command })));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return calls;
}

void test("every registered production command has an ACL definition and a window grant", () => {
  const defined = new Set([...permissions.values()].flat());
  const granted = new Set(capabilities.flatMap((capability) => expand(capability.permissions)));
  const missingDefinitions = [...handlers].filter(([command]) => !defined.has(command)).map(([command]) => command);
  const missingGrants = [...handlers].filter(([command, testOnly]) => !testOnly && !granted.has(command)).map(([command]) => command);
  assert.deepEqual(missingDefinitions, [], "registered commands missing from the application ACL");
  assert.deepEqual(missingGrants, [], "production commands without a window grant");
  assert.deepEqual([...defined].filter((command) => !handlers.has(command)), [], "ACL commands without a native handler");
});

void test("frontend IPC calls have registered handlers and at least one enabled window grant", () => {
  const granted = new Set(capabilities.flatMap((capability) => expand(capability.permissions)));
  for (const { path, command } of frontendCommands()) {
    if (command.startsWith("plugin:")) continue;
    assert.ok(handlers.has(command), `${path}: ${command} has no native handler`);
    assert.ok(granted.has(command), `${path}: ${command} has no window grant`);
  }
});

void test("runtime subscriptions, PTY and system exports stay isolated from auxiliary windows", () => {
  const commands = ["daemon_subscribe", "daemon_send", "acknowledge_runtime_events", "create_project_terminal", "save_conversation_export","install_app_update"];
  for (const command of commands) assert.ok(allowedByWindow("main").has(command), `${command} denied in main`);
  for (const label of ["project-file-test", "desktop-pet"]) {
    for (const command of commands) assert.ok(!allowedByWindow(label).has(command), `${command} unexpectedly granted to ${label}`);
  }
});

void test("independent file windows can persist Markdown preview preferences and open web links", () => {
  assert.ok(allowedByWindow("project-file-test").has("update_app_preferences"), "file preview preference writes are denied");
  assert.ok(allowedByWindow("project-file-test").has("open_external_url"));
  assert.ok(allowedByWindow("main").has("open_external_url"));
  assert.ok(!allowedByWindow("desktop-pet").has("open_external_url"));
});

void test("window entry points retain their required app and plugin permissions", () => {
  const required = {
    main: ["configure_desktop_pet", "daemon_request", "daemon_subscribe", "daemon_send","acknowledge_runtime_events","cancel_native_request","open_project_file_window"],
    "project-file-test": ["initialize_app_storage","daemon_request","cancel_native_request","open_external_url"],
    "desktop-pet": ["get_desktop_pet_state","get_desktop_pet_drag_strategy","get_desktop_pet_position","show_desktop_pet","set_desktop_pet_drag_position","start_desktop_pet_native_drag","move_desktop_pet","layout_desktop_pet","open_desktop_pet_task","daemon_request","cancel_native_request"],
  };
  for (const [label, commands] of Object.entries(required)) {
    for (const command of commands) assert.ok(allowedByWindow(label).has(command), `${label}: ${command} denied`);
  }
  // 插件调用有自己的命名空间；核对事件、剪贴板、自启动和文件窗关闭权限。
  const ids = (entries) => entries.flatMap((entry) => {
    const id = typeof entry === "string" ? entry : entry.identifier;
    return sets.has(id) ? ids(sets.get(id)) : [id];
  });
  for (const capability of capabilities) {
    const enabled = new Set(ids(capability.permissions));
      assert.ok(enabled.has("core:event:allow-listen"), capability.identifier);
      assert.ok(enabled.has("core:event:allow-unlisten"), capability.identifier);
    if (capability.identifier === "default") {
      for (const permission of ["autostart:allow-disable", "autostart:allow-is-enabled", "clipboard-manager:allow-write-text"]) {
        assert.ok(enabled.has(permission), permission);
      }
    }
    if (capability.identifier === "project-file") {
      // Tauri 的关闭监听会先拦截原生关闭，再在草稿保护放行后调用 destroy。
      for (const permission of ["core:window:allow-close", "core:window:allow-destroy"]) {
        assert.ok(enabled.has(permission), `project-file: ${permission} denied after close guard accepts`);
      }
    }
  }
});

void test("terminal test commands are granted only by the dedicated WebView test configuration", () => {
  const production = new Set(capabilities.flatMap((capability) => expand(capability.permissions)));
  const configured = JSON.parse(read("src-tauri/tauri.webview-test.conf.json")).app.security.capabilities;
  const testCommands = new Set(configured.filter((entry) => typeof entry === "object").flatMap((entry) => expand(entry.permissions)));
  for (const [command, testOnly] of handlers) {
    if (!testOnly) continue;
    assert.ok(!production.has(command), `${command} granted in production`);
    assert.ok(testCommands.has(command), `${command} denied in WebView tests`);
  }
});

void test("旧原生业务入口没有旁路权限", () => {
  for(const command of ["read_acp_agent","acp_agent_request","acp_task_request","create_acp_task","acp_plan_request","push_project_commits","connect_runtime"]){
    assert.ok(!handlers.has(command));
    assert.ok(!manifest.has(command));
  }
});

const inventory = read("../docs/internals/rust-backend-inventory.md");
function baseline(section) {
  const block = inventory.split(section)[1]?.split("```text")[1]?.split("```")[0];
  assert.ok(block, section);
  return new Set(block.trim().split(/\s+/u));
}

void test("生产命令和每个窗口的授权与 Rust 迁移基线一致", () => {
  const production = new Set([...handlers].filter(([, testOnly]) => !testOnly).map(([name]) => name));
  const expected = new Set();
  for (const label of ["main", "project-file-*", "desktop-pet"]) {
    const commands = baseline("### `" + label + "` 窗口");
    assert.deepEqual(allowedByWindow(label.replace("*", "test")), commands, label);
    for (const command of commands) expected.add(command);
  }
  assert.equal(expected.size, 42);
  assert.deepEqual(production, expected);
});
