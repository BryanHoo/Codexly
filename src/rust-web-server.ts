import { createAcpCapabilities } from "../packages/protocol/src/acp-capabilities.js";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CodexlyAccessOptions } from "@codexly/server";

const directory = new URL("../dist/", import.meta.url);
export const binary = fileURLToPath(
  new URL(
    `codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
    directory,
  ),
);

export interface WebOptions {
  access?: CodexlyAccessOptions;
  allowExternalFiles?: boolean;
  allowedHosts?: readonly string[];
  staticRoot: string;
  standaloneCwd?: string;
  workspaceRoots?: readonly string[];
}

function compiledAcpHost(): string {
  const target = `${process.platform}-${process.arch}`;
  const name = `@bryanhu/codexly-acp-host-${target}`;
  const executable = process.platform === "win32" ? "acp-host.exe" : "acp-host";
  const app = JSON.parse(readFileSync(new URL("../package.json", directory), "utf8")) as {
    version: string;
    optionalDependencies?: Record<string, string>;
  };
  // 工作区使用同一构建器的本机产物。发布包只接受当前平台、精确同版本的依赖。
  const local =
    !app.optionalDependencies && existsSync(new URL("../pnpm-workspace.yaml", directory));
  const repair = local
    ? "请在项目根目录运行 pnpm build:acp-host。"
    : `请重新安装 Codexly。全局安装可运行 npm install -g --include=optional @bryanhu/codexly@${app.version}`;
  let path: string;
  if (local) {
    path = fileURLToPath(new URL(`../.artifacts/acp/${executable}`, directory));
  } else {
    if (app.optionalDependencies?.[name] !== app.version) {
      throw new Error(`当前 Web 发布包不支持 ${target} 的 ACP 宿主。`);
    }
    let manifest: URL;
    let host: { name: string; version: string } | null;
    try {
      manifest = new URL(import.meta.resolve(`${name}/package.json`));
      host = JSON.parse(readFileSync(manifest, "utf8")) as typeof host;
    } catch {
      throw new Error(`缺少或无法读取 ACP 宿主包 ${name}@${app.version}。${repair}`);
    }
    if (host?.name !== name || host.version !== app.version) {
      throw new Error(`ACP 宿主版本不匹配，需要 ${name}@${app.version}。${repair}`);
    }
    path = fileURLToPath(new URL(executable, manifest));
  }
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new Error(`ACP 宿主文件缺失或没有执行权限（${target}）。${repair}`);
  }
  return path;
}

export function serverConfig(
  options: WebOptions,
  applicationDirectory: string,
  acpHostScript?: string,
) {
  return {
    ...options,
    applicationDirectory,
    standaloneCwd: options.standaloneCwd ?? options.workspaceRoots?.[0] ?? homedir(),
    node: process.execPath,
    nodeVersion: process.version,
    arch: process.arch,
    platform: process.platform,
    capabilities: createAcpCapabilities("codex"),
    acpHost: acpHostScript === undefined ? compiledAcpHost() : process.execPath,
    acpHostScript,
    packageUpdate: fileURLToPath(new URL("package-update-command.js", directory)),
  };
}

export function createRustWebServer(
  options: WebOptions,
  applicationDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
  acpHostScript?: string,
): {
  close(): Promise<void>;
  stopped: AbortSignal;
  listen(options: { host: string; port: number }): Promise<string>;
} {
  const stopped = new AbortController();
  let stop: (() => Promise<void>) | undefined;
  return {
    stopped: stopped.signal,
    async listen({ host, port }: { host: string; port: number }) {
      const config = serverConfig(options, applicationDirectory, acpHostScript);
      const child = spawn(binary, [], {
        env: environment,
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      });
      let closing = false;
      let ready = false;
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          if (ready && !closing) stopped.abort(new Error("Rust Web Server 意外退出"));
          resolve();
        });
      });
      stop = async () => {
        closing = true;
        child.stdin.end();
        // Rust 最多等待请求收尾 2 秒、宿主退出 3 秒，还要给 SQLite 恢复中断任务留出时间。
        const timer = setTimeout(() => child.kill("SIGKILL"), 11_000);
        await closed;
        clearTimeout(timer);
      };
      try {
        return await new Promise<string>((resolve, reject) => {
          child.once("error", reject);
          child.stdin.on("error", reject);
          child.once("close", () => {
            reject(new Error("Rust Web Server 启动失败"));
          });
          let line = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            line += chunk;
            if (!line.includes("\n")) return;
            if (line.trim() === "EADDRINUSE") {
              reject(Object.assign(new Error("端口被占用"), { code: "EADDRINUSE" }));
              return;
            }
            const bound = Number(line.trim());
            if (
              !Number.isInteger(bound) ||
              bound < 1 ||
              bound > 65535 ||
              (port !== 0 && bound !== port)
            ) {
              reject(new Error("Rust Web Server 返回无效端口"));
              return;
            }
            ready = true;
            resolve(`http://${host}:${String(bound)}`);
          });
          child.stdin.write(
            JSON.stringify({
              ...config,
              host,
              port,
            }) + "\n",
          );
        });
      } catch (error) {
        await stop();
        throw error;
      }
    },
    async close() {
      await stop?.();
    },
  };
}
