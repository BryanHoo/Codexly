import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { parseArgs } from "node:util";

import ts from "typescript";

const code = /\.[cm]?[jt]sx?$/u;
const testFile = /\.test\.[cm]?[jt]sx?$/u;
const fullTypes =
  /^(?:tsconfig(?:\.base)?\.json|package\.json|pnpm-(?:lock\.yaml|workspace\.yaml))$/u;
const bins = {
  typescript: "typescript/bin/tsc",
  oxlint: "oxlint/bin/oxlint",
  vitest: "vitest/vitest.mjs",
  knip: "knip/bin/knip.js",
};
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } },
});
if (values.help) {
  console.log("Usage: pnpm check:changed [ref] [--dry-run]");
  process.exit(0);
}
if (positionals.length > 1) throw new Error("Expected at most one Git ref");

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const path = (file) => join(root, file);
const defaultRef = () =>
  spawnSync("git", ["show-ref", "--verify", "--quiet", "refs/remotes/origin/main"], {
    cwd: root,
  }).status === 0
    ? "origin/main"
    : "HEAD";
const ref = positionals[0] ?? defaultRef();
const base = git(
  "merge-base",
  "HEAD",
  git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim(),
).trim();
const diffNames = ["diff", "--name-only", "--no-renames", "-z"];
// 分开读取提交、暂存区与工作树，保留先暂存再被工作树反向修改的路径；重命名需要检查旧路径的消费者。
const files = [
  ...new Set(
    [
      git(...diffNames, base, "HEAD", "--"),
      git(...diffNames, "--cached", "--"),
      git(...diffNames, "--"),
      git("ls-files", "--others", "--exclude-standard", "-z"),
    ].flatMap((output) => output.split("\0").filter(Boolean)),
  ),
].sort();

function readProject(file) {
  const { config, error } = ts.readConfigFile(path(file), ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return config;
}

function tsConfig(project) {
  return project.endsWith(".json") ? project : posix.join(project, "tsconfig.json");
}

function references(project) {
  // 构建引用是类型检查的依赖边，反向闭包能发现受共享包变更影响的调用方。
  const file = tsConfig(project);
  return (readProject(file).references ?? []).map(({ path: relative }) =>
    posix.join(posix.dirname(file), relative),
  );
}

function packageManifest(directory) {
  const file = path(posix.join(directory, "package.json"));
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

function selectSteps() {
  if (files.length === 0) return [];
  const steps = [];
  const projects = references("tsconfig.json");
  const desktop = "desktop";
  const projectDirectories = projects.filter((project) => !project.endsWith(".json"));
  const workspaces = projectDirectories.filter((directory) => packageManifest(directory).name);
  const desktopManifest = packageManifest(desktop);
  const desktopDeps = { ...desktopManifest.dependencies, ...desktopManifest.devDependencies };
  const direct = new Set(
    projects.filter((project) =>
      files.some((file) =>
        project.endsWith(".json")
          ? file === project ||
            /^(?:src|tools|evals)\//u.test(file) ||
            /^(?:[^/]+\.)?config\.[cm]?ts$/u.test(file)
          : file.startsWith(project + "/") && !/\.md$/u.test(file),
      ),
    ),
  );
  if (
    files.some((file) => /^apps\/web\/vite(?:\.proxy\.test|\.config)\.ts$/u.test(file)) &&
    projects.includes("tests")
  )
    direct.add("tests");

  const graph = projects.map((project) => [project, references(project)]);
  // 反复补齐下游项目，直到受影响范围稳定。tsc -b 会自行校验引用图是否合法。
  for (let size = -1; size !== direct.size;) {
    size = direct.size;
    for (const [project, dependencies] of graph) {
      if (dependencies.some((dependency) => direct.has(dependency))) direct.add(project);
    }
  }
  const checkAllTypes = files.some((file) => fullTypes.test(file));
  const affected = checkAllTypes ? projects : projects.filter((project) => direct.has(project));
  if (
    checkAllTypes ||
    files.some((file) =>
      /^desktop\/(?:src\/|(?:tsconfig[^/]*|package)\.json$|[^/]+\.ts$)/u.test(file),
    ) ||
    workspaces.some(
      (directory) =>
        affected.includes(directory) && Object.hasOwn(desktopDeps, packageManifest(directory).name),
    )
  )
    affected.push(desktop);
  if (affected.length > 0)
    steps.push({ tool: "typescript", args: ["-b", "--pretty", "false", ...affected] });

  const existingCode = files.filter(
    (file) => code.test(file) && statSync(path(file), { throwIfNoEntry: false })?.isFile(),
  );
  const desktopCode = existingCode.filter((file) => file.startsWith("desktop/"));
  const rootLint = [
    "--disable-nested-config",
    "--max-warnings",
    "0",
    "--report-unused-disable-directives",
  ];
  const rootCode = existingCode.filter((file) => !file.startsWith("desktop/"));
  if (
    files.includes(".oxlintrc.json") ||
    files.some((file) => file.startsWith("tools/oxlint-plugin/"))
  ) {
    steps.push({ tool: "oxlint", args: [...rootLint, "--ignore-pattern", "desktop/**", "."] });
  } else if (rootCode.length > 0) {
    steps.push({ tool: "oxlint", args: [...rootLint, "--", ...rootCode] });
  }
  if (files.includes("desktop/.oxlintrc.json")) {
    steps.push({ tool: "oxlint", cwd: desktop, args: ["--deny-warnings", "."] });
  } else if (desktopCode.length > 0) {
    steps.push({
      tool: "oxlint",
      cwd: desktop,
      args: ["--deny-warnings", "--", ...desktopCode.map((file) => file.slice(8))],
    });
  }

  const tests = new Set();
  for (const file of files.filter((file) => code.test(file) || file.endsWith(".json"))) {
    const dir = posix.dirname(file);
    if (!statSync(path(dir), { throwIfNoEntry: false })?.isDirectory()) continue;
    const stem = basename(file)
      .replace(code, "")
      .replace(/\.json$/u, "");
    for (const entry of readdirSync(path(dir), { withFileTypes: true })) {
      if (
        entry.isFile() &&
        testFile.test(entry.name) &&
        (entry.name === basename(file) || entry.name.startsWith(stem + "."))
      ) {
        tests.add(posix.join(dir, entry.name));
      }
    }
  }
  if (
    files.some((file) =>
      /^(?:evals\/.*\.ts|crates\/(?:acp-host\/src\/agents\/connection|service\/src)\/generation\.rs|packages\/protocol\/src\/(?:prompt-optimization-defaults|application-preferences-sql)\.json)$/u.test(
        file,
      ),
    ) &&
    existsSync(path("evals/prompts.test.ts"))
  ) {
    tests.add("evals/prompts.test.ts");
  }
  if (files.includes("tools/check-changed.mjs") && existsSync(path("tests/check-changed.test.ts")))
    tests.add("tests/check-changed.test.ts");
  const rootTests = [...tests].filter(
    (file) =>
      /^(?:apps|packages|src)\/.*\.test\.tsx?$|^(?:evals|tests)\/[^/]+\.test\.ts$/u.test(file) &&
      !file.endsWith(".performance.test.ts") &&
      !file.endsWith(".performance.test.tsx"),
  );
  const desktopTests = [...tests].filter(
    (file) => /^desktop\/src\/.*\.test\.ts$/u.test(file) && !file.endsWith(".browser.test.ts"),
  );
  const nodeTests = [...tests].filter((file) =>
    /^(?:tools|desktop\/scripts)\/.*\.test\.mjs$/u.test(file),
  );
  // 评测从编译后的宿主读取实际提示词，不能沿用上次构建的旧实现。
  if (tests.has("evals/prompts.test.ts"))
    steps.push({ tool: "node", args: ["tools/build-acp-host.mjs"] });
  if (rootTests.length > 0) steps.push({ tool: "vitest", args: ["run", ...rootTests] });
  if (desktopTests.length > 0)
    steps.push({
      tool: "vitest",
      cwd: desktop,
      args: ["run", ...desktopTests.map((file) => file.slice(8))],
    });
  if (nodeTests.length > 0)
    steps.push({ tool: "node", args: ["--test", ...nodeTests.map((file) => "./" + file)] });
  const rustToolchainChanged = files.includes("rust-toolchain.toml");
  if (
    rustToolchainChanged ||
    files.some((file) => /^desktop\/src-tauri\/(?:.*\.rs|Cargo\.(?:toml|lock))$/u.test(file))
  )
    steps.push({
      tool: "cargo",
      cwd: desktop,
      args: ["check", "--manifest-path", "src-tauri/Cargo.toml", "--locked"],
    });

  if (rustToolchainChanged || files.some((file) => file.startsWith("crates/")))
    steps.push({
      tool: "cargo",
      args: ["check", "--manifest-path", "crates/Cargo.toml", "--locked"],
    });

  const knipWorkspaces = [...workspaces, desktop];
  const changedWorkspaces = knipWorkspaces.filter((directory) =>
    files.some(
      (file) => file.startsWith(directory + "/") && (code.test(file) || file.endsWith(".json")),
    ),
  );
  if (
    checkAllTypes ||
    files.some(
      (file) =>
        file.startsWith("knip.") ||
        (!knipWorkspaces.some((directory) => file.startsWith(directory + "/")) && code.test(file)),
    )
  ) {
    steps.push({ tool: "knip", args: ["--no-config-hints"] });
  } else if (changedWorkspaces.length > 0) {
    steps.push({
      tool: "knip",
      args: [
        "--no-config-hints",
        ...changedWorkspaces.flatMap((directory) => ["--workspace", directory]),
      ],
    });
  }
  return steps;
}

const steps = selectSteps();
if (values["dry-run"]) {
  console.log(JSON.stringify({ ref, base, files, steps }, null, 2));
} else if (steps.length === 0) {
  console.log("check:changed 无需运行检查。");
} else {
  for (const { tool, cwd = ".", args } of steps) {
    console.log("\n> " + tool + " " + args.join(" "));
    // 通过 Node 运行安装的 JS CLI，Windows 无需经过 .cmd 或 shell 解释 Git 路径。
    const command = tool === "cargo" ? "cargo" : process.execPath;
    const toolArgs = Object.hasOwn(bins, tool)
      ? [join(import.meta.dirname, "../node_modules", bins[tool]), ...args]
      : args;
    const result = spawnSync(command, toolArgs, { cwd: path(cwd), stdio: "inherit" });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = 1;
  }
}
