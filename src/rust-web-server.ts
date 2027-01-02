import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { withoutLanPassword } from "./lan-access.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = new URL("../dist/", import.meta.url);
export const binary = fileURLToPath(
  new URL(
    `codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
    directory,
  ),
);

export interface WebOptions {
  idleTimeoutMs?: number;
  access?: { pairingCode: string; sessionTtlMs?: number };
  allowExternalFiles?: boolean;
  allowedHosts?: readonly string[];
  staticRoot: string;
  standaloneCwd?: string;
  workspaceRoots?: readonly string[];
}

// 仅供源码集成测试。发布入口由 Rust 校验同平台、同版本的可选依赖。
export function compiledAcpHost(): string {
  const candidate = process.env["CODEXLY_COMPILED_ACP_HOST"];
  if (candidate) return candidate;
  return fileURLToPath(
    new URL(
      process.platform === "win32"
        ? "../.artifacts/acp/acp-host.exe"
        : "../.artifacts/acp/acp-host",
      directory,
    ),
  );
}

// 仅在测试的独立应用目录登记外部夹具。宿主、目录回调和历史回放全部使用生产路径。
export function registerFixtureAgents(
  root: string,
  script = fileURLToPath(new URL("../tests/fixtures/fake-acp-agent.mjs", import.meta.url)),
) {
  const directory = join(root, "engines/acp/agents");
  mkdirSync(directory, { recursive: true });
  for (const engine of ["codex", "acp-fixture"]) {
    writeFileSync(
      join(directory, engine + ".json"),
      JSON.stringify({
        engine,
        name: engine,
        enabled: true,
        command: process.execPath,
        args: [script, engine],
        env: { CODEXLY_FIXTURE_CONTROL: root, CODEX_HOME: join(root, ".codex") },
      }),
      { flag: "wx" },
    );
  }
}

function serverConfig(options: WebOptions, applicationDirectory: string, acpHostScript?: string) {
  return {
    idleTimeoutMs: 3_000,
    ...options,
    applicationDirectory,
    standaloneCwd: options.standaloneCwd ?? options.workspaceRoots?.[0] ?? homedir(),
    node: process.execPath,
    nodeVersion: process.version,
    acpHost: acpHostScript === undefined ? compiledAcpHost() : process.execPath,
    acpHostScript,
  };
}

export function createRustWebServer(
  options: WebOptions,
  applicationDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
  acpHostScript?: string,
): {
  close(): Promise<void>;
  disconnect(): Promise<void>;
  stopped: AbortSignal;
  listen(options: { host: string; port: number }): Promise<string>;
} {
  const stopped = new AbortController();
  let stop: ((teardown: boolean) => Promise<void>) | undefined;
  return {
    stopped: stopped.signal,
    async listen({ host, port }: { host: string; port: number }) {
      const config = serverConfig(options, applicationDirectory, acpHostScript);
      const child = spawn(binary, [], {
        env: withoutLanPassword(environment),
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      });
      let closing = false;
      let ready = false;
      // Windows 上共享后台可能继续持有启动器的输出管道。断开单个入口只等进程退出，
      // 最终清场仍要等待管道关闭，避免测试提前删除后台正在使用的 SQLite 文件。
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      });
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          if (ready && !closing) stopped.abort(new Error("Rust Web Server 意外退出"));
          resolve();
        });
      });
      stop = async (teardown) => {
        if (!closing) {
          closing = true;
          // 仅显式清场才停止最后一个隔离实例。普通 EOF 与生产客户端退出一致。
          child.stdin.end(teardown ? "teardown\n" : "");
        }
        // Rust 最多等待请求收尾 2 秒、宿主退出 3 秒，还要给 SQLite 恢复中断任务留出时间。
        const timer = setTimeout(() => child.kill("SIGKILL"), 11_000);
        await (teardown ? closed : Promise.race([exited, closed]));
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
        await stop(true);
        throw error;
      }
    },
    async close() {
      await stop?.(true);
    },
    async disconnect() {
      await stop?.(false);
    },
  };
}
