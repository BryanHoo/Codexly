import {
  CURATED_ACP_ENGINES,
  type AcpAgentRegistration,
  type AgentEngine,
} from "@codexly/protocol";
import { basename } from "node:path";
import type { RegistryAgent } from "./agent-installer.js";
import codefreePackage from "../../codefree-o-acp/package.json" with { type: "json" };
import snapshot from "./registry-snapshot.json" with { type: "json" };

// 只信任编译进宿主的本地归档，工作目录或运行时环境无法替换安装来源。
declare const Bun: { embeddedFiles: File[] };
const archive =
  typeof Bun === "undefined"
    ? undefined
    : Bun.embeddedFiles.find((file) => basename(file.name) === "codefree-o-acp.tgz");
// 目录跟踪独立适配器版本，厂商 CLI 版本由适配器自行固定。
const { name: codefreeName, version: codefreeVersion } = codefreePackage;
export const codefreeAgent: RegistryAgent & { description: string } = {
  id: "codefree-o",
  name: "CodeFree O",
  version: codefreeVersion,
  description: "CodeFree O coding agent",
  distribution: {
    npx: { package: `${codefreeName}@${codefreeVersion}`, ...(archive && { archive }) },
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
  "codefree-o": "codefree-o",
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
  "codefree-o": ["codefree-o-acp", "codefree-o"],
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
    // 自动发现的 agy 可能早于会话隔离参数；只有托管安装使用分发清单的完整参数。
    args: entry.id === "antigravity-acp" ? ["acp"] : (spec?.args ?? []),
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
    throw new Error("请在 ACP 设置中重新安装 Antigravity，或安装官方 agy CLI");
  return { command, args: ["acp"], ...(record.env ? { env: record.env } : {}) };
}

export function isStableAgentVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(value);
}
