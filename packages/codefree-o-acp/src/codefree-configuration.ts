import type { CodefreeServer } from "./codefree-server.js";

interface Choice {
  value: string;
  name: string;
}
export interface CodefreeOption {
  id: string;
  name: string;
  category: string;
  description?: string;
  type: "select";
  currentValue: string;
  options: Choice[];
}

interface Entry {
  loading: ReturnType<typeof loadConfiguration>;
  expires: number;
}
const catalogs = new WeakMap<CodefreeServer, Map<string, Entry>>();

export function clearCodefreeConfiguration(server: CodefreeServer) {
  catalogs.delete(server);
}

export async function readCodefreeConfiguration(server: CodefreeServer, cwd: string) {
  // 私有 MCP 和模型刷新均会创建新的服务，按进程与真实目录隔离快照和在途请求。
  let entries = catalogs.get(server);
  if (!entries) {
    entries = new Map();
    catalogs.set(server, entries);
  }
  let entry = entries.get(cwd);
  if (!entry || entry.expires <= Date.now()) {
    entry = { loading: loadConfiguration(server, cwd), expires: Infinity };
    entries.set(cwd, entry);
    try {
      const result = await entry.loading;
      // 厂商 CLI 不保证发送配置更新事件。空目录可能还在初始化，下一次直接重查。
      if (result.models.length) entry.expires = Date.now() + 60_000;
      else entries.delete(cwd);
    } catch (error) {
      entries.delete(cwd);
      throw error;
    }
  }
  const { models, configOptions } = await entry.loading;
  // 会话会追加审批和推理选项、改写 currentValue，只有底层候选列表可共享。
  return { models, configOptions: configOptions.map((option) => ({ ...option })) };
}

async function loadConfiguration(server: CodefreeServer, cwd: string) {
  const signal = AbortSignal.timeout(8_000);
  const [catalog, agents] = await Promise.all([
    server.json<{
      providers: {
        id: string;
        models: Record<
          string,
          { name: string; limit?: { context: number }; variants?: Record<string, unknown> }
        >;
      }[];
      default: Record<string, string>;
    }>("/config/providers", cwd, undefined, signal),
    server.json<{ name: string; mode: string; hidden?: boolean }[]>(
      "/agent",
      cwd,
      undefined,
      signal,
    ),
  ]).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError")
      throw new Error("CodeFree O 模型或 Agent 配置读取超时，请重试", { cause: error });
    throw error;
  });
  const models = catalog.providers.flatMap((p) =>
    Object.entries(p.models).map(([id, m]) => ({
      value: p.id + "/" + id,
      name: m.name,
      limit: m.limit?.context,
      variants: Object.keys(m.variants ?? {}),
    })),
  );
  const modes = agents
    .filter((a) => !a.hidden && a.mode !== "subagent")
    .map((a) => ({ value: a.name, name: a.name }));
  const preferred = models.find(({ value }) => {
    const [provider, ...id] = value.split("/");
    return provider && catalog.default[provider] === id.join("/");
  });
  const configOptions = [
    {
      id: "model",
      name: "模型",
      category: "model",
      type: "select" as const,
      currentValue: preferred?.value ?? models[0]?.value ?? "",
      options: models,
    },
    {
      id: "mode",
      name: "模式",
      category: "mode",
      type: "select" as const,
      currentValue: modes.find((m) => m.value === "build")?.value ?? modes[0]?.value ?? "",
      options: modes,
    },
  ].filter((o) => o.options.length);
  return { configOptions, models };
}
