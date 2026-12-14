import { AcpAgentInstallError } from "@codexly/core";
import { findAgentExecutable, type AgentCommand } from "./agent-executable.js";
import { lstat, readdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Value } from "@sinclair/typebox/value";
import {
  AcpAgentRegistrationSchema,
  isAgentEngine,
  type AcpAgentRegistration,
  type AcpAgentCatalogPage,
  type AcpAgentCatalogProgress,
  type AcpAgentInstallationStage,
  type AcpAgentOperation,
  type AgentEngine,
} from "@codexly/protocol";
import * as agents from "./agent-registry.js";
import type { AcpStorageLeases } from "./storage-lease.js";
import { installRegistryAgent, type RegistryAgent } from "./agent-installer.js";
import { isStableAgentVersion } from "./agent-registry-update.js";
import { refreshAgentPath, resolveAgentEnvironment } from "./agent-environment.js";
import {
  CODEX_ACP_PACKAGE,
  isManagedCodexComplete,
  isManagedCodexEntry,
} from "./managed-codex-runtime.js";
import { AcpAgentRecords, registered, type Installation } from "./agent-catalog-record.js";
import { readDevReplay, replayCatalog, replayEngine } from "./dev-replay.js";
import { NativeAgentCli, codefreeUpgradeCommand } from "./agent-native-cli.js";
import { withAgentUpdateStatus } from "./agent-update-status.js";
interface Dependencies {
  find(name: string): Promise<string | undefined>;
  disabled?(engine: AgentEngine): Promise<void>;
  connected?(engine: AgentEngine): Promise<boolean>;
  readyForAutoEnable?: (engine: AgentEngine) => Promise<boolean>;
  install(
    agent: RegistryAgent,
    directory: string,
    signal: AbortSignal,
    report: (progress: AcpAgentInstallationStage) => void,
  ): Promise<AgentCommand>;
}
/** 每个 Agent 独立原子记录；持锁后重读，多个 Web/桌面宿主不能覆盖彼此配置。 */
export class AcpAgentCatalog {
  readonly #pending = new Map<AgentEngine, Promise<void>>();
  readonly #operations = new Map<AgentEngine, AcpAgentOperation>();
  readonly #setup = new Set<AgentEngine>();
  readonly #detected = new Set<AgentEngine>();
  readonly #errors = new Map<AgentEngine, string>();
  #discovery: Promise<void> | undefined;
  #checked: number | undefined;
  readonly #controller = new AbortController();
  readonly #dependencies: Dependencies;
  readonly #records: AcpAgentRecords;
  readonly #replay: AgentCommand | undefined;
  readonly #cli = new NativeAgentCli(() => this.launchEnvironment(), this.#controller.signal);
  constructor(
    readonly directory: string,
    dependencies: Partial<Dependencies> = {},
    readonly leases?: AcpStorageLeases,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.#replay = readDevReplay(environment);
    this.#records = new AcpAgentRecords(directory, this.#controller.signal, this.#cli, leases);
    this.#dependencies = {
      find: async (name) => findAgentExecutable(name, await this.launchEnvironment()),
      install: async (agent, path, signal, report) =>
        installRegistryAgent(agent, path, await this.launchEnvironment(), signal, report),
      ...dependencies,
    };
  }
  launchEnvironment(): Promise<NodeJS.ProcessEnv> {
    // 一轮发现、安装和启动共享同一次 Shell 探测，显式刷新时重新读取。
    return resolveAgentEnvironment(this.environment);
  }
  progress(): AcpAgentCatalogProgress {
    const checked = this.#checked;
    return {
      ...(checked !== undefined && { discovery: { checked, total: agents.registry.size } }),
      operations: [...this.#operations.values()],
    };
  }
  async #checkRuntimeParent(engine: AgentEngine): Promise<void> {
    // 安装和移除限定在应用目录；拒绝重定向运行时父目录的链接或 Windows junction。
    for (const path of [join(this.directory, "runtimes"), this.#records.runtime(engine)]) {
      const file = await lstat(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      if (file && !file.isDirectory()) throw new AcpAgentInstallError("Agent 私有运行时目录无效");
    }
  }
  async #needsCodexRepair(record: Installation): Promise<boolean> {
    const runtime = this.#records.runtime(record.engine);
    const directory = record.managed ? join(runtime, record.managed.revision) : runtime;
    const entry = record.args[0];
    if (!isManagedCodexEntry(directory, entry)) return false;
    const override = record.env?.["CODEX_PATH"];
    if (override) {
      if (!isAbsolute(override)) return false;
      try {
        await stat(override);
        return false;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
      }
    }
    if (this.environment["CODEX_PATH"]) return false;
    return !(await isManagedCodexComplete(directory, entry));
  }
  async #discover(): Promise<void> {
    this.#checked = 0;
    try {
      for (const [engine, entry] of agents.registry) {
        this.#controller.signal.throwIfAborted();
        // 先读登记状态，停用项连 PATH 和旧版入口迁移都跳过。首次发现待验证的记录仍可重试。
        const stored = await this.#records.read(engine);
        if (stored && ("removed" in stored || (!stored.enabled && !stored.autoEnablePending))) {
          this.#checked += 1;
          continue;
        }
        const names = agents.registryAliases[entry.id] ?? [entry.id];
        let found: string | undefined;
        for (const name of names) {
          found = await this.#dependencies.find(name);
          if (found) break;
        }
        this.#checked += 1;
        if (!found) continue;
        this.#detected.add(engine);
        try {
          if (!agents.keepRegistration(stored)) {
            if (agents.needsManagedAdapter(entry.id, found))
              await this.#install(engine, "automatic");
            else {
              const command = found;
              await this.#operate(engine, entry.name, "automatic", async (report) => {
                report({ stage: "publishing" });
                await this.#records.write(engine, (current) => {
                  const discovered = agents.discoveredAgent(engine, entry, command, current);
                  return discovered && !current && this.#dependencies.readyForAutoEnable
                    ? { ...discovered, autoEnablePending: true }
                    : discovered;
                });
              });
            }
          }
          await this.#enableDiscovered(engine, entry.name);
        } catch (error) {
          this.#errors.set(engine, AcpAgentInstallError.from(error, "自动准备 Agent 失败").message);
        }
      }
    } finally {
      this.#checked = undefined;
    }
  }
  async #enableDiscovered(engine: AgentEngine, name: string): Promise<void> {
    const check = this.#dependencies.readyForAutoEnable;
    if (!check) return;
    const record = registered(await this.#records.read(engine));
    if (!record?.autoEnablePending) return;
    await this.#operate(engine, name, "automatic", async () => {
      if (!(await check(engine))) return;
      // 检查连接时不持有写锁。重新读取配置，保留检查期间用户的停用或修改。
      await this.#records.write(engine, (current) => {
        if (!isDeepStrictEqual(current, record)) return;
        const { autoEnablePending: _pending, ...configured } = record;
        return { ...configured, enabled: true };
      });
    });
  }
  async refresh(): Promise<AcpAgentCatalogPage> {
    if (this.#replay) return this.list(false);
    const current = this.#discovery;
    // 同时到达的刷新合用一次扫描，进度计数不能被第二个扫描覆盖。
    await current?.catch(() => undefined);
    if (this.#discovery === current) {
      this.#detected.clear();
      refreshAgentPath(this.environment);
      this.#discovery = this.#discover();
    }
    return this.list();
  }
  async list(discover = true, checkUpdates = false): Promise<AcpAgentCatalogPage> {
    if (this.#replay) return replayCatalog;
    if (discover) await (this.#discovery ??= this.#discover());
    const files = await readdir(this.directory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    });
    const entries = new Map<AgentEngine, { name: string; description: string; version?: string }>(
      agents.registry,
    );
    for (const file of files)
      if (
        file.endsWith(".json") &&
        isAgentEngine(file.slice(0, -5)) &&
        !entries.has(file.slice(0, -5) as AgentEngine)
      )
        entries.set(file.slice(0, -5) as AgentEngine, { name: file.slice(0, -5), description: "" });
    const page = {
      agents: await Promise.all(
        [...entries].map(async ([engine, entry]) => {
          const stored = await this.#records.read(engine);
          if (stored && "removed" in stored && !agents.registry.has(engine)) return undefined;
          const record = registered(stored);
          const distribution = agents.registry.get(engine);
          const canUpdate =
            record?.enabled &&
            distribution &&
            (this.#records.isManaged(record, distribution) ||
              this.#records.supportsNativeUpdate(record) ||
              agents.isLegacyAntigravity(record));
          const installedVersion =
            record?.enabled && distribution
              ? await this.#records.installedVersion(record, distribution).catch(() => undefined)
              : record?.managed?.version;
          const error = this.#errors.get(engine);
          return {
            engine,
            name: record?.name ?? entry.name,
            description: entry.description,
            ...(entry.version ? { version: entry.version } : {}),
            ...(installedVersion ? { installedVersion } : {}),
            ...(canUpdate ? { canUpdate: true } : {}),
            installed: !!record,
            enabled: record?.enabled ?? false,
            detected: this.#detected.has(engine),
            environmentKeys: Object.keys(record?.env ?? {}),
            ...(record ? { command: record.command, args: record.args } : {}),
            ...(error ? { error } : {}),
          };
        }),
      ).then((rows) => rows.filter((row) => row !== undefined)),
    };
    return checkUpdates ? withAgentUpdateStatus(page, this.#controller.signal) : page;
  }
  #operate(
    engine: AgentEngine,
    name: string,
    action: AcpAgentOperation["action"],
    work: (report: (progress: AcpAgentInstallationStage) => void) => Promise<void>,
  ): Promise<void> {
    if (this.#controller.signal.aborted)
      return Promise.reject(new AcpAgentInstallError("ACP Agent 目录已关闭"));
    const existing = this.#pending.get(engine);
    if (existing) {
      if (action === "automatic" || action === this.#operations.get(engine)?.action)
        return existing;
      return Promise.reject(new AcpAgentInstallError("Agent 正在执行其他操作，请稍后重试"));
    }
    const report = (progress: AcpAgentInstallationStage) => {
      this.#operations.set(engine, { engine, name, action, progress });
    };
    report({ stage: action === "remove" ? "removing" : "preparing" });
    const pending = work(report)
      .then(() => {
        this.#errors.delete(engine);
      })
      .finally(() => {
        this.#pending.delete(engine);
        this.#operations.delete(engine);
      });
    this.#pending.set(engine, pending);
    return pending;
  }
  install(engine: AgentEngine): Promise<void> {
    return this.#install(engine, "install");
  }
  update(engine: AgentEngine): Promise<void> {
    return this.#install(engine, "update");
  }
  async runtimeVersion(engine: AgentEngine): Promise<string | undefined> {
    const record = registered(await this.#records.read(engine));
    const entry = agents.registry.get(engine);
    if (!record?.enabled) return record?.managed?.version;
    if (entry) return this.#records.installedVersion(record, entry).catch(() => undefined);
  }
  #install(
    engine: AgentEngine,
    action: "automatic" | "install" | "update" | "repair",
  ): Promise<void> {
    const entry = agents.registry.get(engine);
    if (!entry) return Promise.reject(new AcpAgentInstallError("仅支持安装或更新精选 Agent"));
    return this.#operate(
      engine,
      entry.name,
      action === "repair" ? "automatic" : action,
      async (report) => {
        let staged: string | undefined;
        await this.#records.write(
          engine,
          async (stored) => {
            if (action === "automatic" && stored) return;
            const record = registered(stored);
            let release: RegistryAgent = entry;
            if (action === "repair") {
              // 另一请求可能已经修复或移除了 Agent。持锁重读，沿用原适配器版本与启动配置。
              if (!record || !(await this.#needsCodexRepair(record))) return;
              const version = await this.#records.installedVersion(record, entry);
              if (isStableAgentVersion(version)) {
                release = {
                  ...entry,
                  version,
                  distribution: { npx: { package: `${CODEX_ACP_PACKAGE}@${version}` } },
                };
              }
            } else if (action === "update") {
              if (!record)
                throw new AcpAgentInstallError("此 Agent 由本机管理，请通过原安装方式更新");
              if (!record.enabled) throw new AcpAgentInstallError("请先启用此 Agent");
              const legacy = agents.isLegacyAntigravity(record);
              const managed = legacy || this.#records.isManaged(record, entry);
              if (!managed && !this.#records.supportsNativeUpdate(record))
                throw new AcpAgentInstallError("此 Agent 由本机管理，请通过原安装方式更新");
              report({ stage: "checking" });
              // 持安装锁重读本地版本，另一宿主已更新时只检查目录，不重复下载。
              const installedVersion = legacy
                ? undefined
                : await this.#records.installedVersion(record, entry);
              const update = await agents.findAgentUpdate(
                entry,
                installedVersion,
                this.#controller.signal,
              );
              if (!update) return;
              if (!managed) {
                report({ stage: "installing" });
                const codefree = entry === agents.codefreeAgent;
                const command = codefree
                  ? await codefreeUpgradeCommand(record, (name) => this.#dependencies.find(name))
                  : record.command;
                await this.#cli.upgrade(
                  { ...record, command },
                  update.version,
                  codefree ? ["upgrade", update.version] : ["update"],
                );
                return command === record.command ? undefined : { ...record, command };
              }
              release = update;
            } else {
              if (record) return;
              release = await agents.resolveAgentRelease(entry, this.#controller.signal);
            }
            await this.#checkRuntimeParent(engine);
            // 每次安装使用新目录；更新失败或记录尚未发布时，旧路径仍然可用。
            const revision = `revision-${randomUUID()}`;
            const directory = join(this.#records.runtime(engine), revision);
            const command = await this.#dependencies.install(
              release,
              directory,
              this.#controller.signal,
              report,
            );
            staged = directory;
            const executable = command.args[0];
            if (
              engine === "codex" &&
              isManagedCodexEntry(directory, executable) &&
              !(await isManagedCodexComplete(directory, executable))
            )
              throw new AcpAgentInstallError("托管 Codex 缺少 CLI 或 Code Mode 辅助程序");
            report({ stage: "publishing" });
            // 旧进程（含另一宿主启动的进程）仍可能按旧路径加载辅助程序。
            // shortcut: 旧版本在移除 Agent 时统一清理，能跨宿主确认版本已空闲后再提前回收。
            // 本机 CLI 仅用于发现，托管适配器自行选择配套运行时。更新保留用户原有环境。
            const env = { ...command.env, ...record?.env };
            return {
              ...command,
              ...(action === "repair" &&
                record && {
                  args: [...command.args.slice(0, 1), ...record.args.slice(1)],
                }),
              engine,
              name: record?.name ?? entry.name,
              env,
              enabled: record?.enabled ?? false,
              managed: { version: release.version, revision },
              ...(action === "automatic" && this.#dependencies.readyForAutoEnable
                ? { autoEnablePending: true as const }
                : {}),
            };
          },
          async () => {
            if (staged) await rm(staged, { recursive: true, force: true, maxRetries: 3 });
          },
        );
        if (action === "install" && staged) this.#setup.add(engine);
      },
    );
  }
  remove(engine: AgentEngine): Promise<void> {
    return this.#operate(
      engine,
      agents.registry.get(engine)?.name ?? engine,
      "remove",
      async () => {
        const runtime = this.#records.runtime(engine);
        let retired: string | undefined;
        await this.#records.write(
          engine,
          async (stored) => {
            if (!stored || "removed" in stored) return;
            await this.#checkRuntimeParent(engine);
            const trash = `${runtime}.removed-${randomUUID()}`;
            try {
              await rename(runtime, trash);
              retired = trash;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            // 只移除应用私有运行时，绝不根据配置里的 command 删除本机工具。
            // 原子发布移除记录，刷新和另一个宿主也不能把本机 CLI 自动接回。
            return { engine, removed: true };
          },
          async () => {
            if (retired) await rename(retired, runtime);
          },
        );
        this.#setup.delete(engine);
        if (retired)
          await rm(retired, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      },
    );
  }
  async configure(input: AcpAgentRegistration): Promise<void> {
    if (!Value.Check(AcpAgentRegistrationSchema, input)) throw new Error("ACP Agent 配置无效");
    const result = await this.#records.write(input.engine, async (stored) => {
      const current = registered(stored);
      // 旧版已登记的助手仍可调整设置，新登记只接受精选项。
      if (!current && !agents.registry.has(input.engine)) throw new Error("仅支持新增精选 Agent");
      const env = input.env ?? current?.env;
      const sameCommand =
        current?.command === input.command && isDeepStrictEqual(current.args, input.args);
      const enabled = input.enabled && sameCommand && isDeepStrictEqual(current.env, env);
      // 先按关闭状态登记启动配置；启用时在锁内核验当前这份配置的连接。
      if (enabled && !current.enabled) this.#setup.add(input.engine);
      if (enabled && !(await this.#dependencies.connected?.(input.engine)))
        throw new Error("请先登录账号或连接自定义 API");
      return {
        ...input,
        enabled,
        ...(env ? { env } : {}),
        ...(sameCommand && current.managed ? { managed: current.managed } : {}),
      };
    });
    this.#setup.delete(input.engine);
    this.#errors.delete(input.engine);
    if (result && "enabled" in result && !result.enabled)
      await this.#dependencies.disabled?.(input.engine);
  }
  // 每次复用设置或项目连接前重读跨宿主开关。只有安装和用户主动启用时允许先完成认证。
  async assertAvailable(engine: AgentEngine, authentication = false): Promise<void> {
    if (!this.#replay) await this.#available(engine, authentication);
  }
  async #available(engine: AgentEngine, authentication: boolean) {
    const record = await this.#records.read(engine);
    if (!record) return;
    if (
      !("removed" in record) &&
      (record.enabled || (authentication && (record.autoEnablePending || this.#setup.has(engine))))
    )
      return record;
    throw new Error("请先在 ACP 中安装并启用此 Agent");
  }
  async close(): Promise<void> {
    this.#controller.abort();
    await Promise.allSettled([this.#discovery, ...this.#pending.values()]);
  }
  readonly openCodeConnected = async (cwd: string, engine: AgentEngine = "acp-opencode") =>
    this.#cli.openCodeConnected(await this.command(engine, true), cwd);
  async command(engine: AgentEngine, allowDisabled = false): Promise<AgentCommand> {
    if (this.#replay) {
      if (engine === replayEngine) return this.#replay;
      throw new Error("Replay 开发宿主只运行本地剧本");
    }
    let record = await this.#available(engine, allowDisabled);
    if (engine === "codex" && record && (await this.#needsCodexRepair(record))) {
      await this.#install(engine, "repair");
      record = await this.#available(engine, allowDisabled);
      if (record && (await this.#needsCodexRepair(record)))
        throw new Error("托管 Codex 运行时不完整，请重试");
    }
    if (!record) throw new Error("请先在 ACP 中安装并启用此 Agent");
    if (engine === "acp-antigravity-acp")
      return agents.resolveNativeAntigravity(record, (name) => this.#dependencies.find(name));
    return this.#records.command(record, agents.registry.get(engine));
  }
}
