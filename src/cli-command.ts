import { runDoctor, type CliDoctorDependencies } from "./cli-doctor.js";
import type { ManagedStartContext } from "./autostart/runtime.js";
import { createLog } from "./autostart/log.js";
import {
  appStorageDirectory,
  defaultCodexHome,
  legacyStorageDirectories,
} from "@codexly/core/app-storage-paths";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  LocalCatalogStore,
  ProjectProjectionStore,
  ProjectRepository,
  WorkbenchPetProvider,
} from "@codexly/core";
import type { AppUpdateProgress } from "@codexly/protocol";
import { inspectOfficialAcpAgents, type AcpRuntimeDiagnostic } from "@codexly/provider-acp";
import {
  createCliAcpRuntime,
  type CliAcpRuntime,
  type CreateCliAcpRuntimeInput,
} from "./cli-acp-runtime.js";
import {
  createCodexlyServer,
  createLocalWorkbenchPetProvider,
  type CreateLocalWorkbenchPetProviderOptions,
  normalizeAllowedHost,
  SqliteStateRepository,
  LocalProjectRepository,
} from "@codexly/server";
import packageManifest from "../package.json" with { type: "json" };
import { createAppUpdateService } from "./app-update.js";
import { parseStartOptions, CLI_COMMAND_HELP, CLI_HELP } from "./cli-command-options.js";
import { createProcessShutdownSignal, waitForAbort } from "./cli-shutdown.js";
import { listenOnAvailablePort } from "./cli-server-listen.js";
import type { CreateServerInput } from "./cli-server-input.js";
import type { CliManagedStateRepository } from "./cli-state-repository.js";
import {
  confirmTerminalAppUpdate,
  createStartupAppUpdateOperations,
  formatTerminalAppUpdateProgress,
  restartCliAfterUpdate,
  STARTUP_UPDATE_APPLIED_ENV,
  type StartupAppUpdateCheck,
} from "./cli-startup-update.js";
import { openSystemBrowser } from "./system-browser.js";
import { createTerminalOutput, type TerminalOutput } from "./terminal-output.js";
import {
  generateLanPairingCode,
  listLanAccessUrls,
  parseSessionTtl,
  validateLanPassword,
} from "./lan-access.js";
interface CliManagedServer {
  close: () => Promise<void>;
  listen: (options: { host: string; port: number }) => Promise<string>;
  recordAcpDiagnostic?: (entry: AcpRuntimeDiagnostic) => void;
  logLifecycle?: (entry: { event: string; signal?: string; phase?: string }) => void;
}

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
  createPetProvider: (input: CreateLocalWorkbenchPetProviderOptions) => WorkbenchPetProvider;
  createAcpRuntime: (input: CreateCliAcpRuntimeInput) => CliAcpRuntime | Promise<CliAcpRuntime>;
  createServer: (input: CreateServerInput) => Promise<CliManagedServer>;
  generateLanPairingCode: () => string;
  listLanAccessUrls: (port: number) => readonly string[];
  openBrowser: (url: string) => Promise<void>;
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
  signal?: AbortSignal;
  stderr?: (message: string) => void;
  stdout?: (message: string) => void;
}

const startupAppUpdate = createStartupAppUpdateOperations(packageManifest.version);

const defaultDependencies: CliDependencies = {
  appVersion: packageManifest.version,
  checkAppUpdate: startupAppUpdate.check,
  inspectAcpAgents: inspectOfficialAcpAgents,
  confirmAppUpdate: confirmTerminalAppUpdate,
  createProjectRepository: ({ projection }) =>
    new LocalProjectRepository(
      projection as CliManagedStateRepository & LocalCatalogStore,
      projection,
    ),
  createPetProvider: createLocalWorkbenchPetProvider,
  createStateRepository: (databasePath) =>
    SqliteStateRepository.open(databasePath, {
      legacyDirectories: legacyStorageDirectories(defaultCodexHome()),
    }),
  createAcpRuntime: createCliAcpRuntime,
  createServer: async (input) => {
    const server = await createCodexlyServer({
      ...input,
    });
    return {
      close: () => server.close(),
      listen: (options) => server.listen(options),
      recordAcpDiagnostic: (entry) => {
        const level =
          entry.phase === "cleanup" && entry.event === "acp_agent_process_exited"
            ? "info"
            : entry.event === "acp_agent_stream_ended" ||
                entry.event === "acp_prompt_output_stalled"
              ? "warn"
              : "error";
        server.log[level]({ component: "acp", ...entry });
      },
      logLifecycle: (entry) => {
        server.log[entry.event.endsWith("_failed") ? "error" : "info"]({
          component: "application",
          pid: process.pid,
          ...entry,
        });
      },
    };
  },
  generateLanPairingCode,
  listLanAccessUrls,
  nodeVersion: process.versions.node,
  openBrowser: openSystemBrowser,
  installAppUpdate: startupAppUpdate.install,
  restartAfterUpdate: restartCliAfterUpdate,
  webRoot: fileURLToPath(new URL("../dist/web", import.meta.url)),
};

export async function runStart(
  args: readonly string[],
  dependencies: CliDependencies,
  signal: AbortSignal | undefined,
  output: TerminalOutput,
  managed?: Pick<ManagedStartContext, "options" | "environment" | "background" | "onReady">,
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

  if (!managed?.background && process.env[STARTUP_UPDATE_APPLIED_ENV] !== "1") {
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

  const ownedShutdown = signal ? null : createProcessShutdownSignal();
  const shutdownSignal = signal ?? ownedShutdown?.signal;
  if (!shutdownSignal) {
    throw new Error("Shutdown signal is unavailable");
  }

  let runtime: CliAcpRuntime | undefined;
  let server: CliManagedServer | undefined;
  let stateRepository: CliManagedStateRepository | undefined;
  let journal: Awaited<ReturnType<typeof createLog>> | undefined;
  const writeLog = managed?.background ? output.plain : (line: string) => journal?.write(line);

  try {
    // 启动位置不参与内部运行：多个 Web 实例共用应用数据目录，由端口和业务事务处理并发。
    const runtimeCwd = homedir();
    stateRepository = await dependencies.createStateRepository(
      join(applicationDirectory, "state.sqlite3"),
    );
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
    // 默认生产装配只创建共享 ACP Runtime；首次请求之前不启动任何智能体。
    runtime = await dependencies.createAcpRuntime({
      applicationDirectory,
      store: stateRepository,
      environment,
      onDiagnostic: (entry) => server?.recordAcpDiagnostic?.(entry),
    });
    const provider = runtime;
    const petProvider = dependencies.createPetProvider({ assetHome: defaultCodexHome() });
    const appUpdateService = createAppUpdateService({
      appVersion: dependencies.appVersion,
    });
    server = await dependencies.createServer({
      // 托管运行复用已有日志目的地，HTTP 与 Provider 诊断也进入脱敏且有上限的后台日志。
      logDestination: { write: writeLog },
      ...(access === undefined ? {} : { access }),
      ...(allowedHosts === undefined ? {} : { allowedHosts }),
      projectRepository,
      providerConnectionRepository: stateRepository,
      provider,
      preloadModelCatalog: false,
      petProvider,
      installAppUpdate: appUpdateService.install,
      readAppInfo: appUpdateService.read,
      readAppUpdateProgress: appUpdateService.readProgress,
      queueRepository: stateRepository,
      submissionRepository: stateRepository,
      asyncQuestionRepository: stateRepository,
      projectTodoRepository: stateRepository,
      settingsRepository: stateRepository,
      localCatalogStore: stateRepository,
      staticRoot: dependencies.webRoot,
      // 显式工作区仍控制临时任务边界；未配置时使用稳定的用户目录，不继承终端目录。
      standaloneCwd: options.workspaceRoots?.[0] ?? runtimeCwd,
      ...(options.workspaceRoots === undefined ? {} : { workspaceRoots: options.workspaceRoots }),
    });
    const host = options.lan === true ? "0.0.0.0" : "127.0.0.1";
    const activePort = await listenOnAvailablePort(server, host, port);
    if (!managed?.background && server.logLifecycle) {
      try {
        // 以实际监听端口命名，允许同机多个 Web 实例各自轮转。
        journal = await createLog(
          join(applicationDirectory, "logs", `web-${String(activePort)}.log`),
        );
      } catch {
        output.warning("无法写入 Web 诊断日志，运行期间仍可导出诊断。");
      }
    }
    server.logLifecycle?.({ event: "web_app_started" });
    if (activePort !== port) {
      output.warning(`端口 ${String(port)} 已被占用，已自动切换到端口 ${String(activePort)}。`);
    }
    await managed?.onReady({ host, port: activePort });
    output.success("Codexly 已启动");

    if (access !== undefined) {
      const urls = dependencies.listLanAccessUrls(activePort);
      output.warning("局域网模式使用未加密的 HTTP，请仅在可信网络中使用。");
      if (urls.length === 0) {
        output.warning("未找到可用的局域网 IPv4 地址，服务仍在运行。");
      } else {
        output.info(`局域网访问地址:\n${urls.map((url) => `  ${url}`).join("\n")}`);
      }
      if (options.lanPassword === undefined) {
        output.info(`配对码: ${access.pairingCode}`);
      } else {
        output.info("已使用自定义访问密码（不会在终端回显）。");
      }
      output.info(
        options.sessionTtl === undefined
          ? "会话有效期: 永不过期（仅当前进程）"
          : `会话有效期: ${options.sessionTtl}（固定期限，不自动续期）`,
      );
      output.info(
        options.lanPassword === undefined
          ? "重启 Codexly 后，当前配对码和所有局域网会话将失效。"
          : "重启 Codexly 后，所有局域网会话将失效；固定访问密码保持有效。",
      );
    } else {
      output.info(`访问地址: http://127.0.0.1:${String(activePort)}`);
    }

    if (!managed?.background && options.lan !== true && options.noOpen !== true) {
      try {
        await dependencies.openBrowser(`http://127.0.0.1:${String(activePort)}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.warning(`无法自动打开浏览器，请手动访问上述地址。原因: ${message}`);
      }
    }

    // ACP 进程故障由所属会话交付；Web 服务保持可用，让用户修复认证或重新连接。
    await waitForAbort(shutdownSignal);
    const reason: unknown = shutdownSignal.reason;
    server.logLifecycle?.({
      event: "web_app_stopping",
      ...(reason === "SIGINT" || reason === "SIGTERM" ? { signal: reason } : {}),
    });
    return 0;
  } finally {
    // 每层 finally 都保证后续资源被回收，避免单个关闭错误遗留长驻进程。
    const closePhase = async (phase: string, resource?: { close(): Promise<void> }) => {
      try {
        await resource?.close();
      } catch (error) {
        server?.logLifecycle?.({ event: "web_app_cleanup_failed", phase });
        throw error;
      }
    };
    try {
      try {
        await closePhase("server", server);
      } finally {
        try {
          await closePhase("acp", runtime);
        } finally {
          await closePhase("storage", stateRepository);
        }
      }
      if (shutdownSignal.aborted) server?.logLifecycle?.({ event: "web_app_stopped" });
    } finally {
      ownedShutdown?.cleanup();
      await journal?.flush().catch(() => {
        output.warning("Web 诊断日志写入失败。");
      });
    }
  }
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const dependencies = options.dependencies ?? defaultDependencies;
  const stdout = options.stdout ?? ((message: string) => process.stdout.write(message));
  const stderr = options.stderr ?? ((message: string) => process.stderr.write(message));
  const colorEnabled =
    options.color ?? (process.stdout.isTTY && process.env["NO_COLOR"] === undefined);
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
        runStart([], dependencies, context.signal, context.output, context),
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
      output.plain(`codexly ${dependencies.appVersion}\n`);
      return 0;
    }
    if (command === "doctor") {
      return await runDoctor(args, dependencies, output);
    }
    if (command === "start") {
      return await runStart(args, dependencies, options.signal, output);
    }
    throw new Error(`未知命令: ${command}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.error(message);
    return 1;
  }
}
