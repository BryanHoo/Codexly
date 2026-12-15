import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { AcpAgentInstallError } from "@codexly/core";
import type { AgentCommand } from "./agent-executable.js";
import { isStableAgentVersion } from "./agent-registry.js";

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

/** 复用目录的宿主环境执行原生 CLI，进程失败时只公开已知诊断。 */
export class NativeAgentCli {
  readonly #probes = new Map<string, { fingerprint: string; result: Promise<string> }>();

  constructor(
    private readonly environment: () => Promise<NodeJS.ProcessEnv>,
    private readonly signal: AbortSignal,
  ) {}

  async version(spec: AgentCommand): Promise<string> {
    const file = await stat(spec.command);
    // 同一个二进制可以被另一个宿主或 CLI 原地更新。文件变化后重新探测，普通列表读取不重复启动进程。
    const fingerprint = JSON.stringify([spec.command, file.ino, file.ctimeMs, file.size, spec.env]);
    const key = basename(spec.command).toLowerCase();
    const probe = this.#probes.get(key);
    if (probe?.fingerprint === fingerprint) return probe.result;
    const result = this.#readVersion(spec).then(({ stdout }) => {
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

  async #readVersion(spec: AgentCommand) {
    const result = execute(spec.command, ["--version"], {
      env: { ...(await this.environment()), ...spec.env },
      signal: this.signal,
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    result.child.stdin?.end();
    return result;
  }
}
