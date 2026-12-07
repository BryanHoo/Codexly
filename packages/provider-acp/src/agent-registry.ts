import {
  CURATED_ACP_ENGINES,
  type AcpAgentRegistration,
  type AgentEngine,
} from "@codexly/protocol";
import { basename } from "node:path";
import { AcpAgentInstallError, NPM_REGISTRIES } from "@codexly/core";
import { fetchDirect } from "@codexly/core/direct-fetch";
import type { RegistryAgent } from "./agent-installer.js";
import { findRegistryUpdate, isStableAgentVersion } from "./agent-registry-update.js";
import snapshot from "./registry-snapshot.json" with { type: "json" };

// 首次安装使用已验证的版本，手动更新查询发布方的 npm latest 标签。
const codefreePackage = "@srdcloud/codefree-o";
export const codefreeAgent: RegistryAgent & { description: string } = {
  id: "codefree-o",
  name: "CodeFree O",
  version: "1.11.2",
  description: "CodeFree O coding agent",
  distribution: {
    npx: { package: `${codefreePackage}@1.11.2`, args: ["serve"] },
  },
};

function engineOf(id: string): AgentEngine {
  return id === "codex-acp" ? "codex" : id === "claude-acp" ? "claude" : `acp-${id}`;
}

const distributions = new Map<AgentEngine, RegistryAgent & { description: string }>(
  [...snapshot.agents, codefreeAgent].map((entry) => [engineOf(entry.id), entry]),
);

// 全量快照提供分发元数据，宿主只为精选项建立可探测及可安装的目录。
export const registry = new Map<AgentEngine, RegistryAgent & { description: string }>(
  CURATED_ACP_ENGINES.map((engine) => {
    const entry = distributions.get(engine);
    if (!entry) throw new Error(`精选 ACP Agent 缺少分发配置：${engine}`);
    return [engine, entry];
  }),
);

// 原生 CLI 可触发安装配套适配器，已经支持 ACP 的入口优先直接复用。
const nativeCliNames: Record<string, string> = {
  "codex-acp": "codex",
  "claude-acp": "claude",
};

export function needsManagedAdapter(id: string, command: string): boolean {
  // Windows 的 npm 批处理入口不可直接 spawn，沿用无 Shell 的托管启动方式。
  return (
    /\.(cmd|bat)$/i.test(command) ||
    basename(command)
      .replace(/\.exe$/i, "")
      .toLowerCase() === nativeCliNames[id]
  );
}
export const registryAliases: Record<string, string[]> = {
  "codex-acp": ["codex-acp", "codex"],
  "claude-acp": ["claude-agent-acp", "claude-acp", "claude"],
  "antigravity-acp": ["agy", "antigravity"],
  // Windows 的 npm 全局安装把原生入口放在同级 node_modules 下，可直接启动。
  ...(process.platform === "win32"
    ? { "codefree-o": ["node_modules/@srdcloud/codefree-o/bin/codefree-o", "codefree-o"] }
    : {}),
};

type Registration = AcpAgentRegistration | { engine: AgentEngine; removed: true };

export function isLegacyAntigravity(record: Registration | undefined): boolean {
  return (
    record?.engine === "acp-antigravity-acp" &&
    "command" in record &&
    !/^(?:agy|antigravity)(?:\.exe)?$/iu.test(basename(record.command))
  );
}

export function keepRegistration(record: Registration | undefined): boolean {
  return record !== undefined && !isLegacyAntigravity(record);
}

export function discoveredAgent(
  engine: AgentEngine,
  entry: RegistryAgent,
  command: string,
  current: Registration | undefined,
): AcpAgentRegistration | undefined {
  if (keepRegistration(current)) return;
  const { npx, uvx, binary } = entry.distribution;
  const spec = npx ?? uvx ?? Object.values(binary ?? {})[0];
  const legacy = current && "command" in current ? current : undefined;
  // 切换旧安装时沿用启用状态与显式环境。官方 CLI 使用自己的默认会话目录。
  return {
    engine,
    name: legacy?.name ?? entry.name,
    command,
    args: spec?.args ?? [],
    env: legacy?.env ?? spec?.env ?? {},
    enabled: legacy?.enabled ?? false,
  };
}

export async function resolveNativeAntigravity(
  record: AcpAgentRegistration,
  find: (name: string) => Promise<string | undefined>,
) {
  if (!isLegacyAntigravity(record))
    return {
      command: record.command,
      args: record.args[0] === "acp" ? record.args : ["acp"],
      ...(record.env ? { env: record.env } : {}),
    };
  const command = await find("agy");
  if (!command || !/^agy(?:\.exe)?$/iu.test(basename(command)))
    throw new Error("请在 ACP 设置中更新 Antigravity，或安装官方 agy CLI");
  return { command, args: ["acp"], ...(record.env ? { env: record.env } : {}) };
}

export async function findAgentUpdate(
  entry: RegistryAgent,
  installedVersion: string | undefined,
  signal: AbortSignal,
): Promise<RegistryAgent | undefined> {
  if (entry === codefreeAgent) {
    try {
      // 官方源优先，避免同步较慢的镜像把强制升级误判为已是最新版。
      const version = await codefreeLatestVersion(signal);
      if (installedVersion && version.localeCompare(installedVersion, "en", { numeric: true }) <= 0)
        return;
      return {
        ...entry,
        version,
        distribution: { npx: { package: `${codefreePackage}@${version}`, args: ["serve"] } },
      };
    } catch (error) {
      throw AcpAgentInstallError.from(error, "检查 CodeFree O 更新失败");
    }
  }
  if (entry.id !== "antigravity-acp") return findRegistryUpdate(entry, installedVersion, signal);
  // Antigravity 采用 Google CLI 发布清单，ACP Registry 的同名条目仍指向旧运行时。
  if (
    !installedVersion ||
    entry.version.localeCompare(installedVersion, "en", { numeric: true }) > 0
  )
    return entry;
}

async function codefreeLatestVersion(signal: AbortSignal): Promise<string> {
  const [official, mirror] = NPM_REGISTRIES;
  const read = async (registry: string) => {
    const response = await fetchDirect(
      `${registry}/${codefreePackage.replace("/", "%2f")}/latest`,
      {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        redirect: "error",
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new AcpAgentInstallError(
        `读取 CodeFree O 发布版本失败（HTTP ${String(response.status)}）`,
      );
    }
    const data: unknown = await response.json();
    if (data && typeof data === "object" && "version" in data && isStableAgentVersion(data.version))
      return data.version;
    throw new AcpAgentInstallError("CodeFree O 发布版本无效");
  };
  return read(official).catch(() => {
    signal.throwIfAborted();
    return read(mirror);
  });
}
