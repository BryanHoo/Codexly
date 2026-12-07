import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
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

/** 复用目录的宿主环境执行原生 CLI，进程失败时只公开已知诊断。 */
export class CodefreeCli {
  #probe: { fingerprint: string; result: Promise<string> } | undefined;

  constructor(
    private readonly environment: () => Promise<NodeJS.ProcessEnv>,
    private readonly signal: AbortSignal,
  ) {}

  async version(spec: AgentCommand): Promise<string> {
    const file = await stat(spec.command);
    // 同一个二进制可以被另一个宿主或 CLI 原地更新。文件变化后重新探测，普通列表读取不重复启动进程。
    const fingerprint = JSON.stringify([spec.command, file.ino, file.ctimeMs, file.size, spec.env]);
    if (this.#probe?.fingerprint === fingerprint) return this.#probe.result;
    const result = this.#run(spec, ["--version"], 5_000).then(({ stdout }) => {
      const version = stdout.trim();
      if (!isStableAgentVersion(version)) throw new AcpAgentInstallError("CodeFree O 本机版本无效");
      return version;
    });
    this.#probe = { fingerprint, result };
    void result.catch(() => {
      if (this.#probe?.result === result) this.#probe = undefined;
    });
    return result;
  }

  async upgrade(spec: AgentCommand, version: string): Promise<void> {
    try {
      // CLI 根据自身安装方式执行升级。退出码为零也可能表示跳过，必须核对原入口。
      await this.#run(spec, ["upgrade", version], 300_000);
      this.#probe = undefined;
      if ((await this.version(spec)) !== version)
        throw new AcpAgentInstallError(`CodeFree O 未升级到 ${version}，请检查 CLI 的安装方式`);
    } catch (error) {
      throw AcpAgentInstallError.from(error, "升级本机 CodeFree O 失败");
    }
  }

  async #run(spec: AgentCommand, args: string[], timeout: number) {
    const result = execute(spec.command, args, {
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
