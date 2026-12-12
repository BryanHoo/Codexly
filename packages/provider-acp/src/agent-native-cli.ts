import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { AcpAgentInstallError } from "@codexly/core";
import type { AgentCommand } from "./agent-executable.js";
import { isStableAgentVersion } from "./agent-registry-update.js";

const execute = promisify(execFile);

export function isNativeCodefree({ command, args }: AgentCommand): boolean {
  return (
    isAbsolute(command) &&
    /^codefree-o(?:\.exe)?$/i.test(basename(command)) &&
    (args.length === 0 || (args.length === 1 && (args[0] === "serve" || args[0] === "acp")))
  );
}

export function isNativeAntigravity({ command }: AgentCommand): boolean {
  return isAbsolute(command) && /^(?:agy|antigravity)(?:\.exe)?$/i.test(basename(command));
}

export async function codefreeUpgradeCommand(
  record: AgentCommand,
  find: (name: string) => Promise<string | undefined>,
): Promise<string> {
  // 旧记录可能保存了包管理器的版本目录。只有 PATH 入口指向同一个文件时才切回稳定入口。
  const candidate = await find("codefree-o");
  if (candidate && isNativeCodefree({ ...record, command: candidate })) {
    const active = await realpath(record.command).catch(() => undefined);
    if (active && active === (await realpath(candidate).catch(() => undefined))) return candidate;
  }
  return record.command;
}

/** 复用目录的宿主环境执行原生 CLI，进程失败时只公开已知诊断。 */
export class NativeAgentCli {
  readonly #probes = new Map<string, { fingerprint: string; result: Promise<string> }>();

  constructor(
    private readonly environment: () => Promise<NodeJS.ProcessEnv>,
    private readonly signal: AbortSignal,
  ) {}

  async openCodeConnected(spec: AgentCommand, cwd: string): Promise<boolean> {
    // OpenCode 2.x 的 authenticate 是空操作。只读取脱敏连接列表，不访问凭据库或导出密钥。
    if (spec.args.at(-1) !== "acp") return false;
    try {
      const args = [...spec.args.slice(0, -1), "auth", "list", "--format", "json"];
      const { stdout } = await this.#run(spec, args, 5_000, cwd);
      const entries: unknown = JSON.parse(stdout);
      return (
        Array.isArray(entries) &&
        entries.some(
          (entry: unknown) =>
            !!entry &&
            typeof entry === "object" &&
            "id" in entry &&
            typeof entry.id === "string" &&
            entry.id.length > 0 &&
            "connections" in entry &&
            Array.isArray(entry.connections) &&
            entry.connections.some(
              (item: unknown) =>
                !!item &&
                typeof item === "object" &&
                !("status" in item) &&
                "type" in item &&
                (item.type === "credential" || item.type === "env"),
            ),
        )
      );
    } catch {
      // 旧版 CLI、超时或无效输出都不能证明已连接，也不能把原始输出带入诊断。
      return false;
    }
  }

  async version(spec: AgentCommand): Promise<string> {
    const file = await stat(spec.command);
    // 同一个二进制可以被另一个宿主或 CLI 原地更新。文件变化后重新探测，普通列表读取不重复启动进程。
    const fingerprint = JSON.stringify([spec.command, file.ino, file.ctimeMs, file.size, spec.env]);
    const key = basename(spec.command).toLowerCase();
    const probe = this.#probes.get(key);
    if (probe?.fingerprint === fingerprint) return probe.result;
    const result = this.#run(spec, ["--version"], 5_000).then(({ stdout }) => {
      const version = stdout.trim();
      if (!isStableAgentVersion(version)) throw new AcpAgentInstallError("Agent 本机版本无效");
      return version;
    });
    this.#probes.set(key, { fingerprint, result });
    void result.catch(() => {
      if (this.#probes.get(key)?.result === result) this.#probes.delete(key);
    });
    return result;
  }

  async upgrade(spec: AgentCommand, version: string, args: string[]): Promise<void> {
    try {
      // CLI 根据自身安装方式执行升级。退出码为零也可能表示跳过，必须核对原入口。
      await this.#run(spec, args, 300_000);
      this.#probes.delete(basename(spec.command).toLowerCase());
      // agy 自行选择最新版，发布清单检查之后可能已经有更新的版本。
      if ((await this.version(spec)).localeCompare(version, "en", { numeric: true }) < 0)
        throw new AcpAgentInstallError(`Agent 未升级到 ${version}，请检查 CLI 的安装方式`);
    } catch (error) {
      throw AcpAgentInstallError.from(error, "升级本机 Agent 失败");
    }
  }

  async #run(spec: AgentCommand, args: string[], timeout: number, cwd?: string) {
    const result = execute(spec.command, args, {
      cwd,
      env: { ...(await this.environment()), ...spec.env },
      signal: this.signal,
      timeout,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    result.child.stdin?.end();
    return result;
  }
}
