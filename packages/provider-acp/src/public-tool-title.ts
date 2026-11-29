import type { AgentItem, AgentTurn } from "@codexly/protocol";

/** 在交付边界补全标题，保留原始投影供历史回放计算指纹。 */
export function withPublicToolTitle(item: AgentItem): AgentItem {
  return item.type === "tool" && !item.name.trim() ? { ...item, name: "Tool" } : item;
}

export function withPublicToolTitles(turn: AgentTurn): AgentTurn {
  if (!turn.items.some((item) => item.type === "tool" && !item.name.trim())) return turn;
  return { ...turn, items: turn.items.map(withPublicToolTitle) };
}
