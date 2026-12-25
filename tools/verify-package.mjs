import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWebAcp } from "./verify-web-acp.mjs";
import { webTargets } from "../.pnpmfile.mjs";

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

// 发布产物也必须暴露自启动帮助，验证薄入口与原生命令分发的衔接。
for (const [args, expected] of [
  [["autostart", "--help"], "credentials"],
  [["autostart", "enable", "--help"], "--now"],
  [["start", "--help"], "--no-open"],
  [["doctor", "--help"], "ACP agents"],
  [["--version"], `Codexly ${packageManifest.version}\n`],
]) {
  const result = spawnSync(process.execPath, ["dist/cli.js", ...args], {
    encoding: "utf8",
    shell: false,
  });
  if (result.status !== 0 || !result.stdout.includes(expected))
    throw new Error(`Built CLI help failed: ${args.join(" ")}`);
}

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
      /^(?:\.test-dist\/|dist\/(?:(?:providers|server|protocol|core|client)\/|(?:acp|package-update-command|server|scheduled-task-recurrence-worker|historical-attachment-worker|rust-web-server)\.js$))/u.test(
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
    ...(process.platform === "win32" || process.env["CODEXLY_RELEASE_BUILD"] === "1"
      ? ["dist/codexly-web-server-login-win32-x64.exe"]
      : []),
    `dist/codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
    ...(process.env["CODEXLY_RELEASE_BUILD"] === "1"
      ? webTargets.map(
          (target) =>
            "dist/codexly-web-server-" + target + (target.startsWith("win32-") ? ".exe" : ""),
        )
      : []),
    "dist/web/index.html",
    "dist/web/index.html.br",
    "dist/web/index.html.gz",
  ];
  const missingFiles = requiredFiles.filter((path) => !files.has(path));
  // 发布包不得重新携带旧 HTTP 框架或旧服务工厂，包含构建工具拆出的共享 JS 分块。
  for (const file of files) {
    if (!file.startsWith("dist/") || file.startsWith("dist/web/") || !file.endsWith(".js"))
      continue;
    if (file !== "dist/cli.js") throw new Error(`Unexpected CLI business chunk: ${file}`);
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
  if (files.has("dist/sqlite-state-worker.js") || packedManifest.dependencies?.["better-sqlite3"]) {
    throw new Error("Production package must use native SQLite storage");
  }
  // 独立复制启动器，验证缺少对应平台文件时退出且不泄露命令参数。
  const isolatedCli = join(stateRoot, "isolated-cli.mjs");
  writeFileSync(isolatedCli, readFileSync("dist/cli.js"));
  const missingServer = spawnSync(
    process.execPath,
    [isolatedCli, "start", "--lan-password", "private-argument"],
    { encoding: "utf8" },
  );
  if (
    missingServer.status !== 1 ||
    !missingServer.stderr.includes("重新安装") ||
    missingServer.stderr.includes("private-argument")
  )
    throw new Error("Missing native server diagnostic failed");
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
    ["dist/cli.js", "autostart", "run", "--config", autostartConfig],
    {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, HOME: stateRoot, USERPROFILE: stateRoot, CODEX_HOME: stateRoot },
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

  // 使用与发布包相同的原生入口验证反向目录、原始附件和旧设置恢复。
  const host = process.argv[2]
    ? undefined
    : fileURLToPath(
        new URL(
          "../.artifacts/acp/acp-host" + (process.platform === "win32" ? ".exe" : ""),
          import.meta.url,
        ),
      );
  if (host) {
    const result = spawnSync(process.execPath, ["--test", "tools/acp-host.test.mjs"], {
      stdio: "inherit",
      env: { ...process.env, CODEXLY_COMPILED_ACP_HOST: host },
    });
    if (result.status !== 0) throw result.error ?? new Error("Rust ACP host verification failed");
  }
  process.stdout.write(`Package verified: ${manifest.filename} (${manifest.files.length} files)\n`);
} finally {
  rmSync(packRoot, { force: true, recursive: true });
  rmSync(stateRoot, { force: true, recursive: true });
}
