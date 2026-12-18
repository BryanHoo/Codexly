import { runDoctor, type CliDoctorDependencies } from "./cli-doctor.js";
import type { ManagedStartContext } from "./autostart/runtime.js";
import {
  appStorageDirectory,
  defaultCodexHome,
  legacyStorageDirectories,
} from "@codexly/core/app-storage-paths";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LocalCatalogStore, ProjectProjectionStore, ProjectRepository } from "@codexly/core";
import type { AppUpdateProgress } from "@codexly/protocol";
import { inspectOfficialAcpAgents } from "@codexly/provider-acp";
import {
  normalizeAllowedHost,
  SqliteStateRepository,
  LocalProjectRepository,
} from "@codexly/server";
import packageManifest from "../package.json" with { type: "json" };
import { parseStartOptions, CLI_COMMAND_HELP, CLI_HELP } from "./cli-command-options.js";
import { launchServer } from "./cli-launch.js";
import type { CliManagedStateRepository } from "./cli-state-repository.js";
import {
  confirmTerminalAppUpdate,
  createStartupAppUpdateOperations,
  formatTerminalAppUpdateProgress,
  restartCliAfterUpdate,
  STARTUP_UPDATE_APPLIED_ENV,
  type StartupAppUpdateCheck,
} from "./cli-startup-update.js";
import { createTerminalOutput, type TerminalOutput } from "./terminal-output.js";
import {
  generateLanPairingCode,
  listLanAccessUrls,
  parseSessionTtl,
  validateLanPassword,
} from "./lan-access.js";
interface CliManagedProjectRepository extends ProjectRepository {
  migrateLegacyProjects(options: { recoverUnassigned: boolean }): Promise<void>;
  synchronize(): ReturnType<ProjectRepository["list"]>;
}

export interface CliDependencies extends CliDoctorDependencies {
  checkAppUpdate: () => Promise<StartupAppUpdateCheck>;
  confirmAppUpdate: (currentVersion: string, latestVersion: string) => Promise<boolean>;
  createProjectRepository: (input: {
    projection: ProjectProjectionStore;
  }) => CliManagedProjectRepository;
  launchServer: typeof launchServer;
  generateLanPairingCode: () => string;
  listLanAccessUrls: (port: number) => readonly string[];
  installAppUpdate: (
    version: string,
    onProgress?: (progress: AppUpdateProgress) => void,
  ) => Promise<void>;
  restartAfterUpdate: (args: readonly string[]) => Promise<number>;
  webRoot: string;
}

export interface RunCliOptions {
  color?: boolean;
  dependencies?: CliDependencies;
  stderr?: (message: string) => void;
  stdout?: (message: string) => void;
}

const startupAppUpdate = createStartupAppUpdateOperations(packageManifest.version);

const defaultDependencies: CliDependencies = {
  launchServer,
  appVersion: packageManifest.version,
  checkAppUpdate: startupAppUpdate.check,
  inspectAcpAgents: inspectOfficialAcpAgents,
  confirmAppUpdate: confirmTerminalAppUpdate,
  createProjectRepository: ({ projection }) =>
    new LocalProjectRepository(
      projection as CliManagedStateRepository & LocalCatalogStore,
      projection,
    ),
  createStateRepository: (databasePath) =>
    SqliteStateRepository.open(databasePath, {
      legacyDirectories: legacyStorageDirectories(defaultCodexHome()),
    }),
  generateLanPairingCode,
  listLanAccessUrls,
  nodeVersion: process.versions.node,
  installAppUpdate: startupAppUpdate.install,
  restartAfterUpdate: restartCliAfterUpdate,
  webRoot: fileURLToPath(new URL("../dist/web", import.meta.url)),
};

async function runStart(
  args: readonly string[],
  dependencies: CliDependencies,
  output: TerminalOutput,
  color: boolean,
  managed?: ManagedStartContext,
): Promise<number> {
  const applicationDirectory = dependencies.appDataDirectory ?? appStorageDirectory();
  const environment = managed?.environment ?? process.env;
  // 托管实例只使用已保存的参数，避免登录环境里的 CODEXLY_* 改变服务行为。
  const options = managed?.options ?? parseStartOptions(args, environment);
  if (options.sessionTtl !== undefined && options.lan !== true) {
    throw new Error("--session-ttl 只能与 --lan 一起使用");
  }
  if (options.lanPassword !== undefined && options.lan !== true) {
    throw new Error("--lan-password 只能与 --lan 一起使用");
  }
  if (options.lanPassword !== undefined) {
    validateLanPassword(options.lanPassword);
  }
  const allowedHosts = options.allowedHosts?.map(normalizeAllowedHost);
  const port = options.port ?? 3210;
  const sessionTtlMs = options.sessionTtl ? parseSessionTtl(options.sessionTtl) : undefined;
  const access =
    options.lan !== true
      ? undefined
      : {
          pairingCode: options.lanPassword ?? dependencies.generateLanPairingCode(),
          ...(sessionTtlMs === undefined ? {} : { sessionTtlMs }),
        };

  if (!managed && process.env[STARTUP_UPDATE_APPLIED_ENV] !== "1") {
    const update = await dependencies.checkAppUpdate();
    if (update.status === "check-failed") {
      output.warning("无法检查 Codexly 更新，将继续启动当前版本。");
    } else if (update.status === "available" && update.latestVersion !== null) {
      const shouldUpdate = await dependencies.confirmAppUpdate(
        dependencies.appVersion,
        update.latestVersion,
      );
      if (shouldUpdate) {
        output.info(`正在更新 Codexly 到 ${update.latestVersion}...`);
        await dependencies.installAppUpdate(update.latestVersion, (progress) => {
          output.info(formatTerminalAppUpdateProgress(progress));
        });
        output.success(`Codexly 已更新到 ${update.latestVersion}，正在重新启动。`);
        return await dependencies.restartAfterUpdate(["start", ...args]);
      }
      output.info("已跳过更新，继续启动当前版本。");
    }
  }

  const stateRepository = await dependencies.createStateRepository(
    join(applicationDirectory, "state.sqlite3"),
  );
  try {
    const projectRepository = dependencies.createProjectRepository({
      projection: stateRepository,
    });
    const projectSourceMigration = await stateRepository.readProjectSourceMigration();
    if (!projectSourceMigration.completed) {
      await projectRepository.migrateLegacyProjects({
        recoverUnassigned: projectSourceMigration.recoverUnassigned,
      });
    }
    await projectRepository.synchronize();
    if (!projectSourceMigration.completed) {
      await stateRepository.completeProjectSourceMigration();
    }
  } finally {
    // execve 不会执行 JS 清理逻辑，迁移事务和 Worker 必须在交接前全部结束。
    await stateRepository.close();
  }
  if (managed?.signal.aborted) return 0;
  await dependencies.launchServer({
    applicationDirectory,
    environment,
    host: options.lan ? "0.0.0.0" : "127.0.0.1",
    port,
    color,
    openBrowser: !managed && !options.lan && !options.noOpen,
    showCode: !!access && !options.lanPassword && !managed,
    lanUrls: access ? dependencies.listLanAccessUrls(port) : [],
    ...(options.sessionTtl === undefined ? {} : { sessionTtl: options.sessionTtl }),
    ...(managed && { managed: managed.runtime }),
    ...(access && { access }),
    ...(options.allowExternalFiles && { allowExternalFiles: true }),
    ...(allowedHosts && { allowedHosts }),
    ...(options.workspaceRoots && { workspaceRoots: options.workspaceRoots }),
    standaloneCwd: options.workspaceRoots?.[0] ?? homedir(),
    staticRoot: dependencies.webRoot,
  });
  return 0;
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const dependencies = options.dependencies ?? defaultDependencies;
  const stdout = options.stdout ?? ((message: string) => process.stdout.write(message));
  const stderr = options.stderr ?? ((message: string) => process.stderr.write(message));
  const colorEnabled =
    options.color ?? (process.stdout.isTTY ? process.env["NO_COLOR"] === undefined : false);
  const output = createTerminalOutput(stdout, stderr, colorEnabled);
  const [requestedCommand, ...rawArgs] = argv;
  // 空参数使用主启动流程，使直接执行 `codexly` 与显式 `codexly start` 完全一致。
  const command = requestedCommand ?? "start";
  // `pnpm run <script> -- ...` 会把分隔符传给脚本；只剥离命令后的首个分隔符。
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

  try {
    if (command === "autostart") {
      const { runAutostartCommand } = await import("./autostart/command.js");
      return await runAutostartCommand(args, output, (context) =>
        runStart([], dependencies, context.output, false, context),
      );
    }
    // 全局标志只接受独立调用；子命令帮助必须位于命令之后。
    if (
      command === "--help" ||
      command === "-h" ||
      (!command.startsWith("-") && (args[0] === "--help" || args[0] === "-h"))
    ) {
      if (args.length > (command.startsWith("-") ? 0 : 1)) {
        throw new Error(`未知选项: ${args[command.startsWith("-") ? 0 : 1] ?? "<empty>"}`);
      }
      const help = command.startsWith("-") ? CLI_HELP : CLI_COMMAND_HELP[command];
      if (!help) throw new Error(`未知命令: ${command}`);
      output.plain(help);
      return 0;
    }
    if (command === "version" || command === "--version" || command === "-V") {
      if (args.length > 0) throw new Error(`未知选项: ${args[0] ?? "<empty>"}`);
      output.plain(`Codexly ${dependencies.appVersion}\n`);
      return 0;
    }
    if (command === "doctor") {
      return await runDoctor(args, dependencies, output);
    }
    if (command === "start") {
      return await runStart(args, dependencies, output, colorEnabled);
    }
    throw new Error(`未知命令: ${command}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.error(message);
    return 1;
  }
}
