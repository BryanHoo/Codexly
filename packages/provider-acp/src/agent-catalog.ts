import { AcpAgentInstallError } from "@codexly/core";
import { findAgentExecutable, type AgentCommand } from "./agent-executable.js";
import { readdir, rename, rm, stat } from "node:fs/promises";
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
import { refreshAgentPath, resolveAgentEnvironment } from "./agent-environment.js";
import { isManagedCodexComplete, isManagedCodexEntry } from "./managed-codex-runtime.js";
import { AcpAgentRecords, registered, type Installation } from "./agent-catalog-record.js";
import { readDevReplay, replayCatalog, replayEngine } from "./dev-replay.js";
import { NativeAgentCli, isNativeCodefree } from "./agent-native-cli.js";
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
  #startup?: Promise<void>;
  #background?: Promise<void>;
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
  async #needsRepair(record: Installation): Promise<boolean> {
    if (record.engine === "acp-codefree-o") return isNativeCodefree(record);
    if (record.engine !== "codex") return false;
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
    await this.#startup;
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
  async list(discover = true): Promise<AcpAgentCatalogPage> {
    if (this.#replay) return replayCatalog;
    if (discover) await (this.#discovery ??= this.#discover());
    else await this.#startup;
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
    return {
      agents: await Promise.all(
        [...entries].map(async ([engine, entry]) => {
          const stored = await this.#records.read(engine);
          if (stored && "removed" in stored && !agents.registry.has(engine)) return undefined;
          const record = this.#records.active(registered(stored));
          const distribution = agents.registry.get(engine);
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
  async runtimeVersion(engine: AgentEngine): Promise<string | undefined> {
    await this.#startup;
    const record = this.#records.active(registered(await this.#records.read(engine)));
    const entry = agents.registry.get(engine);
    if (!record?.enabled) return record?.managed?.version;
    if (entry) return this.#records.installedVersion(record, entry).catch(() => undefined);
  }
  // 启动只等本地版本选择。后台串行准备新版本，不占用配置写锁或首次会话。
  start(appStartedAt = performance.timeOrigin): Promise<void> {
    if (this.#replay) return Promise.resolve();
    if (this.#background) return this.#background;
    const jobs: (() => Promise<void>)[] = [];
    this.#startup = Promise.all(
      [...agents.registry].map(async ([engine, entry]) => {
        try {
          const target = await this.#records.selectRelease(engine, entry, appStartedAt);
          if (target)
            jobs.push(async () => {
              try {
                await this.#records.stage(engine, entry, target, (directory) =>
                  this.#dependencies.install(
                    entry,
                    directory,
                    this.#controller.signal,
                    () => undefined,
                  ),
                );
              } catch (error) {
                if (!this.#controller.signal.aborted)
                  this.#errors.set(
                    engine,
                    AcpAgentInstallError.from(error, "后台准备 Agent 失败").message,
                  );
              }
            });
        } catch (error) {
          this.#errors.set(
            engine,
            AcpAgentInstallError.from(error, "读取待启用 Agent 失败").message,
          );
        }
      }),
    ).then(() => undefined);
    this.#background = this.#startup.then(async () => {
      for (const job of jobs) {
        if (this.#controller.signal.aborted) break;
        await job();
      }
    });
    return this.#background;
  }
  #install(engine: AgentEngine, action: "automatic" | "install" | "repair"): Promise<void> {
    const entry = agents.registry.get(engine);
    if (!entry) return Promise.reject(new AcpAgentInstallError("仅支持安装精选 Agent"));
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
            // 在跨宿主锁内复核，首次安装、重装与修复均只下载本次发布验证的分发包。
            if (action === "repair") {
              if (!record || !(await this.#needsRepair(this.#records.active(record) ?? record)))
                return;
            } else if (record) return;
            await this.#records.checkRuntimeParent(engine);
            // 每次安装使用新目录；更新失败或记录尚未发布时，旧路径仍然可用。
            const revision = `revision-${randomUUID()}`;
            const directory = join(this.#records.runtime(engine), revision);
            const command = await this.#dependencies.install(
              entry,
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
            // 旧托管安装改用随包 CLI，手工指定的绝对路径继续生效。下载失败时写锁内不会发布新记录。
            if (
              engine === "acp-codefree-o" &&
              record &&
              isNativeCodefree(record) &&
              !this.#records.isManaged(record, entry)
            )
              env["CODEFREE_O_PATH"] = record.command;
            return {
              ...command,
              ...(action === "repair" &&
                engine === "codex" &&
                record && {
                  args: [...command.args.slice(0, 1), ...record.args.slice(1)],
                }),
              engine,
              name: record?.name ?? entry.name,
              env,
              enabled: record?.enabled ?? false,
              managed: { version: entry.version, revision },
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
            await this.#records.checkRuntimeParent(engine);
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
    await this.#startup;
    // 启用检查会在登记锁内连接 Agent，必须先完成旧入口迁移，避免连接时重入同一把锁。
    if (input.enabled && input.engine === "acp-codefree-o" && isNativeCodefree(input)) {
      const previous = registered(await this.#records.read(input.engine));
      if (previous?.command === input.command && isDeepStrictEqual(previous.args, input.args)) {
        await this.#install(input.engine, "repair");
        const migrated = registered(await this.#records.read(input.engine));
        if (!migrated?.managed || isNativeCodefree(migrated))
          throw new Error("CodeFree O ACP 迁移失败，请重试");
        input = {
          ...input,
          command: migrated.command,
          args: migrated.args,
          env: { ...migrated.env, ...input.env },
        };
      }
    }
    const result = await this.#records.write(input.engine, async (stored) => {
      const original = registered(stored);
      const current = this.#records.active(original);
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
        ...(sameCommand && original?.managed
          ? { command: original.command, args: original.args, managed: original.managed }
          : {}),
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
    await this.#startup;
    const record = await this.#records.read(engine);
    if (!record) return;
    if (
      !("removed" in record) &&
      (record.enabled || (authentication && (record.autoEnablePending || this.#setup.has(engine))))
    )
      return this.#records.active(record);
    throw new Error("请先在 ACP 中安装并启用此 Agent");
  }
  async close(): Promise<void> {
    this.#controller.abort();
    await Promise.allSettled([this.#background, this.#discovery, ...this.#pending.values()]);
  }
  async command(engine: AgentEngine, allowDisabled = false): Promise<AgentCommand> {
    if (this.#replay) {
      if (engine === replayEngine) return this.#replay;
      throw new Error("Replay 开发宿主只运行本地剧本");
    }
    let record = await this.#available(engine, allowDisabled);
    const entry = agents.registry.get(engine);
    if (record && (await this.#needsRepair(record))) {
      await this.#install(engine, "repair");
      record = await this.#available(engine, allowDisabled);
      if (record && (await this.#needsRepair(record)))
        throw new Error(`托管 ${entry?.name ?? engine} 运行时不完整，请重试`);
    }
    if (!record) throw new Error("请先在 ACP 中安装并启用此 Agent");
    if (engine === "acp-antigravity-acp")
      return agents.resolveNativeAntigravity(record, (name) => this.#dependencies.find(name));
    return this.#records.command(record, entry);
  }
}
