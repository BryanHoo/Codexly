import { createAcpCapabilities } from "../packages/protocol/src/acp-capabilities.js";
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
  allowedHosts?: readonly string[];
  staticRoot: string;
  standaloneCwd?: string;
  workspaceRoots?: readonly string[];
}

export function serverConfig(
  options: WebOptions,
  applicationDirectory: string,
  acpHost = fileURLToPath(new URL("acp-host.js", directory)),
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
    acpHost,
    packageUpdate: fileURLToPath(new URL("package-update-command.js", directory)),
  };
}

export function createRustWebServer(
  options: WebOptions,
  applicationDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
  acpHost?: string,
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
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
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
              ...serverConfig(options, applicationDirectory, acpHost),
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
