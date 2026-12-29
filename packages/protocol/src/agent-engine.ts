import { Type, type Static } from "@sinclair/typebox";

/** 执行引擎与 API 服务商是两个概念；会话创建后引擎身份不可修改。 */
export const AgentEngineSchema = Type.Union([
  Type.Literal("codex"),
  Type.Unsafe<`acp-${string}`>({ ...Type.String({ pattern: "^acp-[a-z0-9][a-z0-9-]{0,95}$" }) }),
]);
export type AgentEngine = Static<typeof AgentEngineSchema>;

/** 旧会话没有显式字段时沿用 Codex，不能使用当前草稿的选择推断历史归属。 */
export function taskEngine(task: Readonly<{ engine?: AgentEngine }>): AgentEngine {
  return task.engine ?? "codex";
}

/** 新 Agent 使用可移植、不可包含路径的独立身份；旧任务身份保持不变。 */
export function isAgentEngine(value: unknown): value is AgentEngine {
  return (
    value === "codex" || (typeof value === "string" && /^acp-[a-z0-9][a-z0-9-]{0,95}$/.test(value))
  );
}
export function agentEngineName(engine: AgentEngine): string {
  if (engine === "codex") return "Codex";
  // 前缀与末尾的适配器标记属于引擎标识，展示时仅保留名称。
  return engine.slice(4).replace(/-acp$/u, "");
}
