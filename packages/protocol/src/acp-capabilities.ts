import type { AgentEngine } from "./agent-engine.js";
import type { AgentCapabilities } from "./agent-runtime.js";

export const ACP_STEERING_MESSAGE_ID_PREFIX = "acp:message:user:steer:";

/** 同一回合内，直接引导和队列引导分别用已有的请求键和队列 ID 关联实时用户消息。 */
export function acpSteeringMessageId(
  turnId: string,
  source: "direct" | "queue",
  id: string,
): string {
  return `${ACP_STEERING_MESSAGE_ID_PREFIX}${source}:${encodeURIComponent(turnId)}:${encodeURIComponent(id)}`;
}

/** 将应用侧请求键绑定到引导事件，兼容未提供有效请求键的旧调用者。 */
export function withAcpSteeringMessageId<Input extends object>(
  input: Input,
  turnId: string,
  key: unknown,
): Input & { steeringMessageId?: string } {
  if (typeof key !== "string" || key.length > 128 || !key.trim()) return input;
  return { ...input, steeringMessageId: acpSteeringMessageId(turnId, "direct", key) };
}

/** 两端只公布已经实现的 ACP 操作；能力查询不启动 agent，不读取账号或原生设置。 */
export function createAcpCapabilities(engine: AgentEngine): AgentCapabilities {
  return {
    runtime: "acp",
    provider: engine,
    feedback: { upload: false },
    goals: { clear: false, read: false, update: false },
    skills: { list: false, use: false },
    tasks: { fork: true, list: true, read: true, start: true },
    turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
  };
}
