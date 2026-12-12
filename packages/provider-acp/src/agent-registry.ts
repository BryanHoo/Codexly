import {
  CURATED_ACP_ENGINES,
  type AcpAgentRegistration,
  type AgentEngine,
} from "@codexly/protocol";
import { basename } from "node:path";
import { AcpAgentInstallError } from "@codexly/core";
import { fetchDirect } from "@codexly/core/direct-fetch";
import { agentBinaryTarget, type RegistryAgent } from "./agent-installer.js";
import {
  findRegistryUpdate,
  isStableAgentVersion,
  readAcpUpdateRegistry,
} from "./agent-registry-update.js";
import snapshot from "./registry-snapshot.json" with { type: "json" };

// CodeFree O 的服务接口由内置 ACP 适配器调用。验证兼容性后随 Codexly 发布一起调整版本。
const codefreeVersion = "1.12.0";
export const codefreeAgent: RegistryAgent & { description: string } = {
  id: "codefree-o",
  name: "CodeFree O",
  version: codefreeVersion,
  description: "CodeFree O coding agent",
  distribution: {
    npx: { package: `@srdcloud/codefree-o@${codefreeVersion}`, args: ["serve"] },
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
    throw new Error("请在 ACP 设置中更新 Antigravity，或安装官方 agy CLI");
  return { command, args: ["acp"], ...(record.env ? { env: record.env } : {}) };
}

export async function resolveAgentRelease(
  entry: RegistryAgent,
  signal: AbortSignal,
): Promise<RegistryAgent> {
  // 首次安装和卸载后重装共用各 Agent 的版本选择规则。
  const release = await findAgentUpdate(entry, undefined, signal);
  if (!release) throw new AcpAgentInstallError("未找到可安装的 Agent 版本");
  return release;
}

export async function findAgentUpdate(
  entry: RegistryAgent,
  installedVersion: string | undefined,
  signal: AbortSignal,
  readRegistry = () => readAcpUpdateRegistry(signal),
): Promise<RegistryAgent | undefined> {
  if (entry === codefreeAgent) {
    if (
      !installedVersion ||
      entry.version.localeCompare(installedVersion, "en", { numeric: true }) > 0
    )
      return entry;
    return;
  }
  if (entry.id !== "antigravity-acp")
    return findRegistryUpdate(entry, installedVersion, await readRegistry());
  try {
    const release = await fetchAntigravityRelease(entry, signal);
    if (
      !installedVersion ||
      release.version.localeCompare(installedVersion, "en", { numeric: true }) > 0
    )
      return release;
  } catch (error) {
    throw AcpAgentInstallError.from(error, "读取 Antigravity 发布清单失败");
  }
}

async function fetchAntigravityRelease(
  entry: RegistryAgent,
  signal: AbortSignal,
): Promise<RegistryAgent> {
  const target = agentBinaryTarget();
  const binary = entry.distribution.binary?.[target];
  if (!binary) throw new AcpAgentInstallError("Antigravity 没有当前系统的安装包");
  // 与 Google 的 CLI 安装器使用相同的按平台清单，沿用已知的 ACP 入口和 SHA-512 校验。
  const platform = target
    .replace("x86_64", "amd64")
    .replace("aarch64", "arm64")
    .replaceAll("-", "_");
  const response = await fetchDirect(
    `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`,
    { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: "error" },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new AcpAgentInstallError(
      `读取 Antigravity 发布清单失败（HTTP ${String(response.status)}）`,
    );
  }
  const manifest = (await response.json()) as {
    version?: unknown;
    url?: unknown;
    sha512?: unknown;
  } | null;
  const archive = typeof manifest?.url === "string" ? URL.parse(manifest.url) : null;
  if (
    !isStableAgentVersion(manifest?.version) ||
    archive?.origin !== "https://storage.googleapis.com" ||
    !archive.pathname.startsWith(`/antigravity-public/antigravity-cli/${manifest.version}-`) ||
    archive.username ||
    archive.password ||
    typeof manifest.sha512 !== "string" ||
    !/^[0-9a-f]{128}$/i.test(manifest.sha512)
  )
    throw new AcpAgentInstallError("Antigravity 发布清单格式无效");
  return {
    ...entry,
    version: manifest.version,
    distribution: {
      binary: { [target]: { ...binary, archive: archive.href, sha512: manifest.sha512 } },
    },
  };
}
