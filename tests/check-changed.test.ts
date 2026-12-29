import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

test("从合并基点选择下游项目和邻近测试，并保留暂存、删除和未跟踪路径", () => {
  const cwd = mkdtempSync(join(tmpdir(), "codexly-changed-"));
  const script = fileURLToPath(new URL("../tools/check-changed.mjs", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = (path: string, data = "") => {
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const project = (file: string, ...paths: string[]) => {
    write(file, JSON.stringify({ references: paths.map((path) => ({ path })) }));
  };
  const plan = (ref: string) =>
    JSON.parse(
      execFileSync(process.execPath, [script, ref, "--dry-run"], { cwd, encoding: "utf8" }),
    ) as { files: string[]; steps: { tool: string; cwd?: string; args: string[] }[] };
  try {
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    project("tsconfig.json", "./packages/frontend-core", "./packages/protocol", "./apps/web");
    project("packages/protocol/tsconfig.json");
    project("packages/frontend-core/tsconfig.json", "../protocol");
    project("apps/web/tsconfig.json");
    project("desktop/tsconfig.json");
    write("packages/protocol/package.json", '{"name":"@example/protocol"}');
    write("desktop/package.json", '{"dependencies":{"@example/protocol":"workspace:*"}}');
    write("packages/protocol/src/旧 名.ts", "export const value = 1;");
    write("packages/protocol/src/旧 名.test.ts");
    git("add", ".");
    git("commit", "-qm", "base");
    git("branch", "base");
    expect(plan("base").steps).toEqual([]);

    const checkCrates = {
      tool: "cargo",
      args: ["check", "--manifest-path", "crates/Cargo.toml", "--locked"],
    };
    write("rust-toolchain.toml");
    const toolchainSteps = plan("base").steps;
    expect(toolchainSteps).toContainEqual(checkCrates);
    expect(toolchainSteps).toContainEqual({
      tool: "cargo",
      cwd: "desktop",
      args: ["check", "--manifest-path", "src-tauri/Cargo.toml", "--locked"],
    });
    rmSync(join(cwd, "rust-toolchain.toml"));

    write("crates/service/src/lib.rs");
    expect(plan("base").steps).toContainEqual(checkCrates);

    git("rm", "-q", "packages/protocol/src/旧 名.ts");
    git("commit", "-qm", "delete");
    write("desktop/src/menu.ts");
    git("add", "desktop/src/menu.ts");
    write("desktop/src/menu.test.ts");
    const changed = plan("base");
    expect(changed.files).toContain("packages/protocol/src/旧 名.ts");
    expect(changed.steps).toContainEqual({
      tool: "typescript",
      args: ["-b", "--pretty", "false", "packages/frontend-core", "packages/protocol", "desktop"],
    });
    expect(changed.steps).toContainEqual({
      tool: "vitest",
      args: ["run", "packages/protocol/src/旧 名.test.ts"],
    });
    expect(changed.steps).toContainEqual({
      tool: "vitest",
      cwd: "desktop",
      args: ["run", "src/menu.test.ts"],
    });
    expect(changed.steps.find((step) => step.tool === "knip")?.args).toContain("packages/protocol");
    write("evals/cases.ts");
    write("evals/prompts.test.ts");
    git("add", "evals");
    git("commit", "-qm", "add eval");
    for (const source of [
      "evals/cases.ts",
      "crates/acp-host/src/agents/connection/generation.rs",
    ]) {
      write(source, "// changed");
      const generation = plan("HEAD").steps;
      expect(generation).toContainEqual({ tool: "node", args: ["tools/build-acp-host.mjs"] });
      expect(generation).toContainEqual({
        tool: "vitest",
        args: ["run", "evals/prompts.test.ts"],
      });
      git("add", source);
      git("commit", "-qm", "update " + source);
    }
    expect(() =>
      execFileSync(process.execPath, [script, "--dry-run", "missing-base"], {
        cwd,
        stdio: "pipe",
      }),
    ).toThrow();
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
