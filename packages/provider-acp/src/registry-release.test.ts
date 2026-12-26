import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import snapshot from "./registry-snapshot.json" with { type: "json" };
import { codefreeAgent } from "./agent-registry.js";
import { agentBinaryTarget, installRegistryAgent, type RegistryAgent } from "./agent-installer.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import type { AgentCommand } from "./agent-executable.js";

// 安装测试只验证公开的首帧，完整交互由 Rust 宿主和适配器的 stdio 测试覆盖。
async function initialize(
  spec: AgentCommand & { cwd: string; env: NodeJS.ProcessEnv },
  timeout = 30_000,
) {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    timeout,
  });
  const closed = once(child, "close");
  try {
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + "\n",
    );
    for await (const line of lines) {
      const frame = JSON.parse(line) as {
        id?: number;
        result?: {
          protocolVersion: number;
          agentInfo?: { name: string; version: string };
          authMethods?: unknown[];
          _meta?: Record<string, unknown>;
          agentCapabilities?: { sessionCapabilities?: unknown };
        };
      };
      if (frame.id === 1 && frame.result) return frame.result;
    }
    throw new Error("未完成 ACP 握手");
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

const registry: RegistryAgent[] = snapshot.agents;
const official = registry.filter((agent) => ["codex-acp", "claude-acp"].includes(agent.id));
// 大型原生产物的公开 CDN 吞吐会波动，接收停滞仍由安装器提前中止。
const BINARY_TEST_TIMEOUT_MS = 35 * 60_000;

it("官方 Agent 的 npm 分发固定为目录版本", () => {
  expect(official).toHaveLength(2);
  for (const agent of official) {
    const spec = agent.distribution.npx?.package;
    if (!spec) throw new Error("官方目录缺少 npm 分发");
    const name = spec.slice(0, spec.lastIndexOf("@"));
    expect(spec).toBe(`${name}@${agent.version}`);
  }
});

// 发布门禁从快照安装真实固定版本；不允许编译宿主或开发依赖替代被测安装产物。
describe.skipIf(process.env["CODEXLY_REGISTRY_RELEASE_TEST"] !== "1")("目录发布安装与握手", () => {
  it("CodeFree O 独立包在未登录环境完成 ACP 握手", async () => {
    const root = await mkdtemp(join(tmpdir(), "acp-codefree-release-"));
    try {
      // 厂商安装脚本会配置用户运行时。测试将运行时隔离，首次登录留给真实账号流程。
      const env = { ...process.env, OPENCODE_TEST_HOME: root };
      // PR 和发布前校验安装实际 tarball，发布后不传归档路径，强制经过 npm 目录。
      const archive = process.env["CODEXLY_CODEFREE_ARCHIVE"];
      const agent = structuredClone(codefreeAgent);
      if (archive && agent.distribution.npx)
        agent.distribution.npx.archive = new Blob([await readFile(archive)]);
      const installed = await installRegistryAgent(agent, join(root, "runtime"), env);
      const initialization = await initialize({ ...installed, cwd: root, env });
      expect(initialization.agentInfo?.version).toBe(codefreeAgent.version);
      expect(initialization.authMethods).toContainEqual(
        expect.objectContaining({ id: "codefree-browser" }),
      );
      expect(initialization._meta?.["codexly.dev/signedIn"]).toBe(false);
    } finally {
      // Windows 可能在版本进程退出后短暂持有可执行文件。
      await rm(root, { recursive: true, force: true, maxRetries: 8 });
    }
  }, 300_000);
  it.skipIf(process.platform !== "linux").each(["junie"])(
    "%s Linux ZIP 真实安装",
    async (id) => {
      const root = await mkdtemp(join(tmpdir(), "acp-registry-zip-"));
      try {
        const agent = registry.find((entry) => entry.id === id);
        if (!agent) throw new Error("目录缺少 ZIP 测试条目");
        const installed = await installRegistryAgent(agent, join(root, "runtime"));
        expect((await stat(installed.command)).isFile()).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    BINARY_TEST_TIMEOUT_MS,
  );
  const peers = registry.filter((agent) =>
    ["antigravity-acp", "gemini", "qwen-code", "github-copilot-cli"].includes(agent.id),
  );
  const target = agentBinaryTarget();
  for (const agent of [...official, ...peers]) {
    // 同一版本的原生包可能只覆盖部分平台，npm 分发仍需独立验证。
    const kinds = (["npx", "binary"] as const).filter((kind) =>
      kind === "binary" ? agent.distribution.binary?.[target] : agent.distribution.npx,
    );
    it.each(kinds)(
      `${agent.id}@${agent.version} %s 安装后握手`,
      async (kind) => {
        const root = await mkdtemp(join(tmpdir(), "acp-registry-release-"));
        try {
          const distribution = { [kind]: agent.distribution[kind] };
          expect(distribution[kind]).toBeDefined();
          const installed = await installRegistryAgent(
            { ...agent, distribution },
            join(root, "runtime"),
          );
          const codex = join(root, "codex");
          const claude = join(root, "claude");
          await Promise.all([mkdir(codex), mkdir(claude)]);
          const isCopilot = agent.id === "github-copilot-cli";
          const initialization = await initialize(
            {
              ...installed,
              cwd: root,
              env: {
                ...installed.env,
                CODEX_HOME: codex,
                CLAUDE_CONFIG_DIR: claude,
                XDG_CONFIG_HOME: join(root, "config"),
                XDG_DATA_HOME: join(root, "data"),
                XDG_STATE_HOME: join(root, "state"),
                XDG_CACHE_HOME: join(root, "cache"),
                // 隔离本机配置和缓存，并锁定本次从目录安装的 CLI 版本。
                ...(isCopilot
                  ? {
                      COPILOT_HOME: join(root, "copilot"),
                      COPILOT_CACHE_HOME: join(root, "copilot-cache"),
                      COPILOT_AUTO_UPDATE: "false",
                    }
                  : {}),
              },
            },
            // Windows CI 上 Copilot 冷启动曾耗尽默认 30 秒，发布测试单独给出有界等待。
            isCopilot ? 60_000 : 30_000,
          );
          expect(initialization.protocolVersion).toBe(1);
          expect(initialization.agentInfo?.name).toBeTruthy();
          // 基础 v1 Agent 可以省略可选能力；第三方握手只校验稳定版本与身份。
          if (official.includes(agent))
            expect(initialization.agentCapabilities?.sessionCapabilities).toBeDefined();
        } finally {
          // Windows 上原生进程退出后，系统可能稍晚释放可执行文件和工作目录的句柄。
          // Codex 配置目录可能在原有 3.6 秒退避后仍被占用，仅在 Windows 延长清理等待。
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: process.platform === "win32" ? 16 : 8,
          });
        }
      },
      kinds.includes("binary") ? 125 * 60_000 : BINARY_TEST_TIMEOUT_MS,
    );
  }
});
