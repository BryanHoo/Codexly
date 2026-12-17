import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyWebAcp } from "./verify-web-acp.mjs";
import { webTargets } from "../.pnpmfile.mjs";

const require = createRequire(import.meta.url);

function verifyNativeDependencyInstall(name) {
  const manifestPath = require.resolve(`${name}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const hasBindingConfig = existsSync(join(dirname(manifestPath), "binding.gyp"));
  const overridesImplicitInstall =
    manifest.gypfile === false ||
    Boolean(manifest.scripts?.preinstall) ||
    Boolean(manifest.scripts?.install);

  // npm 会为未声明安装钩子的 binding.gyp 包自动执行 node-gyp rebuild。
  if (hasBindingConfig && !overridesImplicitInstall) {
    throw new Error(
      `${name}@${manifest.version} triggers npm's implicit node-gyp rebuild during installation`,
    );
  }
}

const cliResult = spawnSync(process.execPath, ["dist/cli.js", "--help"], {
  encoding: "utf8",
  shell: false,
});

const packageManifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
for (const command of ["codeagent", "codexly"]) {
  if (packageManifest.bin?.[command] !== "dist/cli.js") {
    throw new Error(`Unexpected ${command} bin path: ${packageManifest.bin?.[command]}`);
  }
}

if (cliResult.status !== 0 || !cliResult.stdout.includes("Usage: codexly [command] [options]")) {
  process.stderr.write(cliResult.stderr);
  throw new Error("Built CLI is not executable");
}

// 发布产物也必须暴露自启动帮助，防止动态导入的 CLI 模块在打包后缺失。
for (const [args, expected] of [
  [["autostart", "--help"], "credentials"],
  [["autostart", "enable", "--help"], "--now"],
  [["start", "--help"], "--no-open"],
]) {
  const result = spawnSync(process.execPath, ["dist/cli.js", ...args], {
    encoding: "utf8",
    shell: false,
  });
  if (result.status !== 0 || !result.stdout.includes(expected))
    throw new Error(`Built CLI help failed: ${args.join(" ")}`);
}

verifyNativeDependencyInstall("better-sqlite3");

const packageManagerCli = process.env["npm_execpath"];
if (!packageManagerCli) {
  throw new Error("package:check must run through pnpm so npm_execpath is available");
}

const packRoot = mkdtempSync(join(tmpdir(), "codexly-pack-check-"));
const stateRoot = mkdtempSync(join(tmpdir(), "codexly-package-check-"));
try {
  // 必须生成真实 tarball，dry-run 无法验证发布时转换后的依赖协议。
  const result = spawnSync(
    process.execPath,
    [packageManagerCli, "pack", "--pack-destination", packRoot, "--json"],
    {
      encoding: "utf8",
      shell: false,
    },
  );

  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }

  const output = JSON.parse(result.stdout);
  // pnpm 返回单个对象；保留数组分支便于兼容不同打包器的 JSON 形态。
  const manifest = Array.isArray(output) ? output[0] : output;

  if (!manifest) {
    throw new Error("Package manifest is missing from pack output");
  }

  if (manifest.name !== "@bryanhu/codexly") {
    throw new Error(`Unexpected package name: ${manifest.name}`);
  }

  const files = new Set(manifest.files.map(({ path }) => path));
  if ([...files].some((file) => /^dist\/acp-host(?:$|[.-])/u.test(file)))
    throw new Error("ACP host entry points must ship only in platform packages");
  for (const file of files) {
    if (
      /^(?:\.test-dist\/|dist\/(?:(?:providers|server|protocol|core|client)\/|(?:acp|server|scheduled-task-recurrence-worker|historical-attachment-worker|rust-web-server)\.js$))/u.test(
        file,
      )
    )
      throw new Error(`Unexpected development artifact in package: ${file}`);
  }
  const requiredFiles = [
    "CHANGELOG.md",
    "docs/images/codexly-preview.webp",
    "docs/user/README.md",
    "docs/user/web-autostart.md",
    "docs/user/web-autostart.zh-CN.md",
    "dist/cli.js",
    "dist/package-update-command.js",
    `dist/codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
    ...(process.env["CODEXLY_RELEASE_BUILD"] === "1"
      ? webTargets.map(
          (target) =>
            "dist/codexly-web-server-" + target + (target.startsWith("win32-") ? ".exe" : ""),
        )
      : []),
    "dist/sqlite-state-worker.js",
    "dist/web/index.html",
    "dist/web/index.html.br",
    "dist/web/index.html.gz",
  ];
  const missingFiles = requiredFiles.filter((path) => !files.has(path));
  // 发布包不得重新携带旧 HTTP 框架或旧服务工厂，包含构建工具拆出的共享 JS 分块。
  for (const file of files) {
    if (!file.startsWith("dist/") || file.startsWith("dist/web/") || !file.endsWith(".js"))
      continue;
    if (/fastify|createCodexlyServer|CODEXLY_RUST_WEB/iu.test(readFileSync(file, "utf8")))
      throw new Error(`Legacy web server in package: ${file}`);
  }
  const sourceMapFiles = [...files].filter((path) => path.endsWith(".map"));
  const webBuildMetadataFiles = [...files].filter((path) => path.startsWith("dist/web/.vite/"));

  if (missingFiles.length > 0) {
    throw new Error(`Package is missing required files: ${missingFiles.join(", ")}`);
  }

  if (sourceMapFiles.length > 0) {
    throw new Error(`Package must not include source maps: ${sourceMapFiles.join(", ")}`);
  }

  if (webBuildMetadataFiles.length > 0) {
    throw new Error(
      `Package must not include Web build metadata: ${webBuildMetadataFiles.join(", ")}`,
    );
  }

  // 读取 tarball 内最终 package.json，防止 npm 客户端收到 pnpm 专用协议。
  const packedManifestResult = spawnSync(
    "tar",
    ["-xOf", manifest.filename, "package/package.json"],
    {
      encoding: "utf8",
      shell: false,
    },
  );
  if (packedManifestResult.status !== 0) {
    process.stderr.write(packedManifestResult.stderr);
    throw new Error("Unable to read package.json from packed tarball");
  }

  const packedManifest = JSON.parse(packedManifestResult.stdout);
  await verifyWebAcp(packedManifest, manifest.filename, packRoot, process.argv[2]);
  const dependencyFields = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ];
  const unresolvedDependencies = dependencyFields.flatMap((field) =>
    Object.entries(packedManifest[field] ?? {})
      .filter(([, version]) => /^(catalog|workspace):/.test(version))
      .map(([name, version]) => `${field}.${name}=${version}`),
  );
  if (unresolvedDependencies.length > 0) {
    throw new Error(
      `Package contains unresolved dependency protocols: ${unresolvedDependencies.join(", ")}`,
    );
  }

  // 使用隔离配置启动真实 CLI：故意阻断应用数据库目录，验证后台失败可诊断、退出可回收且凭据不泄漏。
  // Codex 改为按需启动后，执行文件缺失已不再属于 Web 启动失败。
  // 此测试只运行内部入口，不注册或修改宿主系统的登录项。
  const blockedHome = join(stateRoot, "blocked-home");
  writeFileSync(blockedHome, "not a directory");
  // 应用数据不再跟随 CODEX_HOME；仅在冒烟子进程中替换 os.homedir，禁止触碰用户真实目录。
  const isolatedHomeLoader = join(stateRoot, "isolated-home.mjs");
  writeFileSync(
    isolatedHomeLoader,
    `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; os.homedir = () => ${JSON.stringify(stateRoot)}; syncBuiltinESMExports();`,
  );
  writeFileSync(join(stateRoot, ".codexly"), "not a directory");
  const autostartConfig = join(stateRoot, "config.json");
  const testPassword = "Package-Smoke_Lan123456";
  writeFileSync(
    autostartConfig,
    JSON.stringify({
      version: 1,
      node: process.execPath,
      cli: fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      home: stateRoot,
      environment: {},
      start: {
        noOpen: true,
        lan: true,
        lanPassword: testPassword,
        port: 3210,
        codexHome: blockedHome,
        codexBin: join(
          stateRoot,
          process.platform === "win32" ? "missing-codex.exe" : "missing-codex",
        ),
      },
    }),
    { mode: 0o600 },
  );
  const failedService = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(isolatedHomeLoader).href,
      "dist/cli.js",
      "autostart",
      "run",
      "--config",
      autostartConfig,
    ],
    {
      encoding: "utf8",
      shell: false,
      timeout: 20_000,
    },
  );
  const failedState = JSON.parse(readFileSync(join(stateRoot, "runtime.json"), "utf8"));
  const failedLog = readFileSync(join(stateRoot, "service.log"), "utf8");
  if (
    failedService.status !== 1 ||
    failedState.phase !== "failed" ||
    !failedState.error ||
    !failedLog.includes(".codexly")
  ) {
    throw new Error(
      `Built autostart failure recovery failed: status=${String(failedService.status)}, phase=${failedState.phase}, error=${failedState.error ?? failedService.stderr}`,
    );
  }
  if (
    [failedService.stdout, failedService.stderr, JSON.stringify(failedState), failedLog].some(
      (text) => text.includes(testPassword),
    )
  ) {
    throw new Error("Built autostart leaked the saved LAN password");
  }

  // 发布校验必须真实启动 Worker，单纯检查文件清单无法发现相对路径错误。
  const { SqliteStateRepository } = await import("../.test-dist/server.js");
  const repository = await SqliteStateRepository.open(join(stateRoot, "state.sqlite3"), {
    workerUrl: new URL("../dist/sqlite-state-worker.js", import.meta.url),
  });
  // 已有 Codex 索引时，恢复旧会话才会动态加载 node:sqlite。必须走构建后的默认启动器，
  // 直接注入 AcpProcess 会跳过会话路径检查，无法发现打包后所有历史任务都被锁定的回归。
  const { AcpRuntime } = await import("../.test-dist/acp.js");
  const home = join(stateRoot, "codex");
  mkdirSync(home);
  const index = new DatabaseSync(join(home, "state_5.sqlite"));
  index.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
  index.close();
  const runtime = new AcpRuntime(stateRoot, repository, undefined, undefined, undefined, {
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: home,
  });
  runtime.catalog.command = async () => ({
    command: process.execPath,
    args: [fileURLToPath(new URL("../tests/fixtures/fake-acp-agent.mjs", import.meta.url))],
  });
  try {
    await repository.catalog("task.put", {
      id: "package-task",
      projectId: null,
      title: "ACP",
      cwd: stateRoot,
      provider: "codex",
      sessionId: "fixture-existing",
      updatedAt: Math.floor(Date.now() / 1000),
      pinned: false,
      archived: false,
      status: "idle",
    });
    const snapshot = await runtime
      .forTemporary(stateRoot)
      .readTask("package-task", { checkWriteAccess: true });
    if (snapshot.writeAccess !== "writable" || !snapshot.turns.length)
      throw new Error("Built Codex session did not restore writable history");
  } finally {
    await runtime.close();
    await repository.close();
  }

  // 实际启动附件 Worker 并写入正文，覆盖打包后的相对 URL、共享模块及异步文件流程。
  const attachmentWorker = new Worker(
    new URL("../.test-dist/historical-attachment-worker.js", import.meta.url),
  );
  try {
    const text = "附件持久化发布验证";
    const response = once(attachmentWorker, "message", { signal: AbortSignal.timeout(5_000) });
    attachmentWorker.postMessage({
      operation: "persist",
      source: { type: "text", value: text },
      directory: join(stateRoot, "attachments"),
      kind: "text",
      maxBytes: 1_024,
      mediaType: "text/plain",
    });
    const [message] = await response;
    const result = message.result;
    if (
      result?.blobKey !== createHash("sha256").update(text).digest("hex") ||
      readFileSync(result.path, "utf8") !== text
    ) {
      throw new Error("Built attachment worker failed to persist verified bytes");
    }
  } finally {
    await attachmentWorker.terminate();
  }

  process.stdout.write(`Package verified: ${manifest.filename} (${manifest.files.length} files)\n`);
} finally {
  rmSync(packRoot, { force: true, recursive: true });
  rmSync(stateRoot, { force: true, recursive: true });
}
