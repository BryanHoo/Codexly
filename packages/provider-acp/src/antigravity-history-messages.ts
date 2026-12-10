import type { AgentItem, AgentTurn } from "@codexly/protocol";

type Message = Extract<AgentItem, { type: "message" }>;

function messages(turn: AgentTurn, role: Message["role"]): Message[] {
  return turn.items.filter(
    (item): item is Message =>
      item.type === "message" &&
      item.role === role &&
      !item.id.startsWith("acp:child:") &&
      !item.id.startsWith("acp:delegation:"),
  );
}

function legacyMessage(turn: AgentTurn): Message | undefined {
  if (turn.status !== "completed") return undefined;
  const [message, next] = messages(turn, "assistant");
  if (
    !message ||
    next ||
    message.phase !== undefined ||
    !message.id.startsWith("acp:message:assistant:local-") ||
    message.attachments?.length ||
    message.questions?.length
  )
    return undefined;
  return turn.items.slice(turn.items.indexOf(message) + 1).some((item) => item.type === "tool")
    ? message
    : undefined;
}

export function hasMergedAntigravityMessage(turn: AgentTurn): boolean {
  return legacyMessage(turn) !== undefined;
}

export function matchesAntigravityReplay(old: AgentTurn, replay: AgentTurn): boolean {
  const oldUsers = messages(old, "user");
  const replayUsers = messages(replay, "user");
  // Antigravity 回放会重新分配工具 ID。仅用完整用户正文和完整助手正文核对回合。
  return (
    oldUsers.length > 0 &&
    oldUsers.length === replayUsers.length &&
    oldUsers.every((item, index) => item.text === replayUsers[index]?.text) &&
    messages(old, "assistant")
      .map((item) => item.text)
      .join("") ===
      messages(replay, "assistant")
        .map((item) => item.text)
        .join("")
  );
}

/** 边界来自原生回放。保留原回合、用户消息、工具及附件，只重排被合并的助手正文。 */
export function restoreAntigravityMessageBoundaries(old: AgentTurn, replay: AgentTurn): AgentTurn {
  const legacy = legacyMessage(old);
  if (!legacy || messages(old, "user").length !== 1) return old;
  const progress = messages(replay, "assistant");
  const final = progress.pop();
  if (!final?.text) return old;
  return {
    ...old,
    items: [
      ...old.items.flatMap<AgentItem>((item) =>
        item !== legacy
          ? [item]
          : progress.map((message, index) => ({
              id: legacy.id + ":progress:" + String(index),
              type: "message" as const,
              role: "assistant" as const,
              phase: "commentary" as const,
              text: message.text,
            })),
      ),
      { ...legacy, phase: "final_answer" as const, text: final.text },
    ],
  };
}
