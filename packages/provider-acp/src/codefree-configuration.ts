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
export async function readCodefreeConfiguration(
  server: CodefreeServer,
  cwd: string,
  signal?: AbortSignal,
) {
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
  ]);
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
