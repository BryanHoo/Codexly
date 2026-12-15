import { AcpAgentInstallError } from "@codexly/core";
import { randomUUID } from "node:crypto";
import { lstat, readdir, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentCommand } from "./agent-executable.js";
import type { RegistryAgent } from "./agent-installer.js";
import { isManagedCodexComplete, isManagedCodexEntry } from "./managed-codex-runtime.js";
import { isStableAgentVersion } from "./agent-registry.js";
import { isNativeAntigravity, isNativeCodefree, type NativeAgentCli } from "./agent-native-cli.js";
import { Value } from "@sinclair/typebox/value";
import type { AcpStorageLeases } from "./storage-lease.js";
import { AcpAgentRegistrationSchema, isAgentEngine, type AgentEngine } from "@codexly/protocol";
import { Type, type Static } from "@sinclair/typebox";

const Installed = Type.Composite(
  [
    AcpAgentRegistrationSchema,
    Type.Object({
      autoEnablePending: Type.Optional(Type.Literal(true)),
      managed: Type.Optional(
        Type.Object(
          {
            version: Type.String(),
            revision: Type.String({ pattern: "^revision-[0-9a-f-]{36}$" }),
          },
          { additionalProperties: false },
        ),
      ),
    }),
  ],
  { additionalProperties: false },
);
export const CatalogRecordSchema = Type.Union([
  Installed,
  Type.Object(
    { engine: AcpAgentRegistrationSchema.properties.engine, removed: Type.Literal(true) },
    { additionalProperties: false },
  ),
]);
export type Installation = Static<typeof Installed>;
export type CatalogRecord = Static<typeof CatalogRecordSchema>;
export const registered = (record: CatalogRecord | undefined): Installation | undefined =>
  record && !("removed" in record) ? record : undefined;

/** 同一 Agent 的目录记录在跨宿主锁内重读并原子发布，失败时撤销与记录一同发布的文件。 */
export class AcpAgentRecords {
  readonly #selected = new Map<AgentEngine, { base: string; release: Installation }>();
  constructor(
    readonly directory: string,
    private readonly signal: AbortSignal,
    private readonly cli: NativeAgentCli,
    private readonly leases?: AcpStorageLeases,
  ) {}
  runtime(engine: AgentEngine): string {
    return join(this.directory, "runtimes", engine);
  }
  async checkRuntimeParent(engine: AgentEngine): Promise<void> {
    // 安装和移除限定在应用目录；拒绝重定向运行时父目录的链接或 Windows junction。
    for (const path of [join(this.directory, "runtimes"), this.runtime(engine)]) {
      const file = await lstat(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      if (file && !file.isDirectory()) throw new AcpAgentInstallError("Agent 私有运行时目录无效");
    }
  }
  active(record: Installation | undefined) {
    if (!record?.managed) return record;
    const selected = this.#selected.get(record.engine);
    if (selected?.base !== record.managed.revision || !selected.release.managed) return record;
    const { command, args, managed, env } = selected.release;
    // 版本选择只在当前应用进程生效，跨端共享的开关、名称和私有环境仍从主登记实时读取。
    return { ...record, command, args, managed, env: { ...env, ...record.env } };
  }
  async selectRelease(engine: AgentEngine, entry: RegistryAgent, appStartedAt: number) {
    const record = registered(await this.read(engine));
    if (!record?.managed || !record.enabled || !isStableAgentVersion(record.managed.version))
      return;
    const { version, revision } = record.managed;
    const compare = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
    if (compare(entry.version, version) <= 0) return;
    await this.checkRuntimeParent(engine);
    const runtime = this.runtime(engine);
    const prefix = `ready-${revision}-`;
    const releases = (
      await readdir(runtime).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      })
    )
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length))
      .filter(
        (v) => isStableAgentVersion(v) && compare(v, version) > 0 && compare(v, entry.version) <= 0,
      )
      .sort((a, b) => compare(b, a));
    // 只读取本次安装的修订。主程序启动以后才写完的版本，子进程重建时仍不可选。
    let downloaded = false;
    for (const v of releases) {
      const dir = join(runtime, prefix + v);
      if (!(await lstat(dir)).isDirectory()) continue;
      const slot = new AcpAgentRecords(dir, this.signal, this.cli, this.leases);
      const release = registered(await slot.read(engine));
      if (release?.managed?.version !== v || !(await this.#usable(release))) continue;
      if (v === entry.version) downloaded = true;
      if ((await stat(join(dir, engine + ".json"))).mtimeMs >= appStartedAt) continue;
      this.#selected.set(engine, { base: revision, release });
      break;
    }
    if (!downloaded) return { base: revision, dir: join(runtime, prefix + entry.version) };
  }
  async #usable(record: Installation) {
    if (!record.managed) return false;
    const dir = join(this.runtime(record.engine), record.managed.revision);
    const entry = record.args[0];
    const executable = entry && isAbsolute(entry) ? entry : record.command;
    return (
      resolve(executable).startsWith(resolve(dir) + sep) &&
      (await stat(executable).then(
        (file) => file.isFile(),
        () => false,
      )) &&
      (!isManagedCodexEntry(dir, entry) || (await isManagedCodexComplete(dir, entry)))
    );
  }
  async stage(
    engine: AgentEngine,
    entry: RegistryAgent,
    { base, dir }: { base: string; dir: string },
    install: (directory: string) => Promise<AgentCommand>,
  ) {
    await this.checkRuntimeParent(engine);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new AcpAgentInstallError("Agent 暂存目录无效");
    const slot = new AcpAgentRecords(dir, this.signal, this.cli, this.leases);
    const revision = `revision-${randomUUID()}`;
    const destination = join(this.runtime(engine), revision);
    // 暂存记录单独持锁，下载前后均确认用户未移除、停用或替换原安装。
    const current = async () => {
      const record = registered(await this.read(engine));
      return record?.enabled && record.managed?.revision === base;
    };
    if (!(await current())) return;
    await slot.write(
      engine,
      async (stored) => {
        const ready = registered(stored);
        if (ready?.managed?.version === entry.version && (await this.#usable(ready))) return;
        const command = await install(destination);
        const release = {
          ...command,
          engine,
          name: entry.name,
          enabled: true,
          managed: { version: entry.version, revision },
        };
        if (!(await current()) || !(await this.#usable(release)))
          throw new AcpAgentInstallError("待启用 Agent 不可用");
        return release;
      },
      () => rm(destination, { recursive: true, force: true, maxRetries: 3 }),
    );
  }
  isManaged(record: Installation, entry: RegistryAgent): boolean {
    if (record.managed) return true;
    // 旧记录没有来源字段，只有应用目录内的入口或已知 uv 启动签名可作为托管安装更新。
    const native = entry.id === "codefree-o" && isNativeCodefree(record);
    const path = entry.distribution.npx && !native ? record.args[0] : record.command;
    if (path && isAbsolute(path)) {
      const child = relative(this.runtime(record.engine), path);
      if (child && !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))
        return true;
    }
    const packageName = entry.distribution.uvx?.package.split(/@|==/, 1)[0];
    return (
      !!packageName &&
      /^uv(?:\.exe)?$/i.test(basename(record.command)) &&
      record.args[0] === "tool" &&
      record.args[1] === "run" &&
      record.args[2] === "--from" &&
      record.args[3]?.startsWith(`${packageName}==`) === true &&
      record.args[4] === "--"
    );
  }
  hasNativeVersion(record: Installation): boolean {
    if (record.engine === "acp-antigravity-acp") return isNativeAntigravity(record);
    return record.engine === "acp-codefree-o" && isNativeCodefree(record);
  }
  async command(record: Installation, entry?: RegistryAgent): Promise<AgentCommand> {
    const { engine } = record;
    let env = record.env;
    const executableKey =
      engine === "codex"
        ? "CODEX_PATH"
        : engine === "claude"
          ? "CLAUDE_CODE_EXECUTABLE"
          : undefined;
    if (env && executableKey && entry && this.isManaged(record, entry)) {
      const executable = env[executableKey];
      if (executable && isAbsolute(executable)) {
        try {
          await stat(executable);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
          // 旧版自动发现会记录外部二进制绝对路径。文件消失时仅从本次启动环境移除，
          // 让官方适配器使用随包版本，并保留磁盘配置供恢复原路径或手动修改。
          const { [executableKey]: _missing, ...remaining } = env;
          env = remaining;
        }
      }
    }
    return {
      command: record.command,
      // 旧安装记录在实际启动处迁移；手工配置的第三方 ACP 包装器保留原参数。
      args:
        engine === "acp-codefree-o" &&
        /^codefree-o(?:\.exe)?$/i.test(basename(record.command)) &&
        record.args.join(" ") === "acp"
          ? ["serve"]
          : record.args,
      ...(env ? { env } : {}),
    };
  }
  async installedVersion(record: Installation, entry: RegistryAgent): Promise<string | undefined> {
    const managed = this.isManaged(record, entry);
    // agy 可能已自行更新原入口，实际版本优先于托管登记的安装版本。
    if (this.hasNativeVersion(record) && (!managed || record.engine === "acp-antigravity-acp")) {
      const version = await this.cli.version(record).catch((error: unknown) => {
        if (!managed) throw AcpAgentInstallError.from(error, `读取本机 ${entry.name} 版本失败`);
      });
      if (version !== undefined) return version;
    }
    if (!managed) return;
    if (record.managed) return record.managed.version;
    // 旧版托管安装没有版本字段；优先读取已固定的包版本，避免迁移时重装同一版本。
    if (entry.distribution.uvx) {
      const version = record.args[3]?.split("==")[1];
      return isStableAgentVersion(version) ? version : undefined;
    }
    const npm = entry.distribution.npx;
    if (!npm) return undefined;
    const name = npm.package.slice(0, npm.package.lastIndexOf("@"));
    const file = join(this.runtime(record.engine), "node_modules", name, "package.json");
    const version = await readFile(file, "utf8")
      .then((value) => (JSON.parse(value) as { version?: unknown }).version)
      .catch(() => undefined);
    return isStableAgentVersion(version) ? version : undefined;
  }
  async read(engine: AgentEngine): Promise<CatalogRecord | undefined> {
    if (!isAgentEngine(engine)) throw new Error("ACP Agent 标识无效");
    try {
      const file = join(this.directory, `${engine}.json`);
      if ((await stat(file)).size > 512 * 1024)
        throw new AcpAgentInstallError("ACP Agent 配置文件超过大小限制");
      const value: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!Value.Check(CatalogRecordSchema, value) || value.engine !== engine)
        throw new AcpAgentInstallError("ACP Agent 配置文件损坏");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw AcpAgentInstallError.from(error, "读取 ACP Agent 配置失败");
    }
  }
  async write(
    engine: AgentEngine,
    change: (
      current: CatalogRecord | undefined,
    ) => CatalogRecord | undefined | Promise<CatalogRecord | undefined>,
    rollback?: () => Promise<unknown>,
  ): Promise<CatalogRecord | undefined> {
    if (!isAgentEngine(engine)) throw new Error("ACP Agent 标识无效");
    await mkdir(this.directory, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
      throw AcpAgentInstallError.from(error, "创建 ACP Agent 配置目录失败");
    });
    const lock = this.leases
      ? undefined
      : await open(join(this.directory, `${engine}.lock`), "wx", 0o600).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new AcpAgentInstallError("ACP Agent 正由另一宿主配置，请重试");
          throw AcpAgentInstallError.from(error, "创建 ACP Agent 安装锁失败");
        });
    const release = this.leases
      ? await this.leases
          .acquire(`agents:${join(this.directory, engine)}`)
          .catch((error: unknown) => {
            throw AcpAgentInstallError.from(error, "获取 ACP Agent 安装锁失败");
          })
      : async () => {
          await lock?.close();
          await rm(join(this.directory, `${engine}.lock`), { force: true });
        };
    const temporary = join(this.directory, `${engine}.${randomUUID()}.tmp`);
    let operation: string | undefined;
    try {
      const value = await change(await this.read(engine));
      if (!value) return;
      this.signal.throwIfAborted();
      operation = "保存 ACP Agent 配置失败";
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.directory, `${engine}.json`));
      return value;
    } catch (error) {
      try {
        await rollback?.();
      } catch (rollbackError) {
        const failure = AcpAgentInstallError.from(error, operation ?? "准备 ACP Agent 安装失败");
        const detail = AcpAgentInstallError.from(rollbackError, "回滚 ACP Agent 安装失败");
        throw new AcpAgentInstallError(`${failure.message}；${detail.message}`, { cause: failure });
      }
      throw operation ? AcpAgentInstallError.from(error, operation) : error;
    } finally {
      try {
        await rm(temporary, { force: true });
      } finally {
        await release();
      }
    }
  }
}
