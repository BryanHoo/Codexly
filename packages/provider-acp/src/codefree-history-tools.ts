import type { AgentItem, AgentTurn } from "@codexly/protocol";

function isTool(item: AgentItem): item is Extract<AgentItem, { type: "tool" }> {
  return item.type === "tool" && item.id.startsWith("acp:tool:");
}

/** 只为旧投影中明确缺少工具名或编辑差异的历史回合读取原生会话。 */
export function hasMissingCodefreeToolDetails(turn: AgentTurn): boolean {
  const ids = new Set(turn.items.map((item) => item.id));
  return turn.items.some(
    (item) =>
      isTool(item) &&
      (item.name === "Tool" ||
        (item.status === "completed" &&
          item.output === "Edit applied successfully." &&
          !ids.has(item.id + ":files"))),
  );
}

export function restoreCodefreeToolDetails(
  local: AgentTurn,
  nativeItems: ReadonlyMap<string, AgentItem>,
): AgentTurn {
  const ids = new Set(local.items.map((item) => item.id));
  const items: AgentItem[] = [];
  for (const item of local.items) {
    const native = isTool(item) ? nativeItems.get(item.id) : undefined;
    if (native?.type !== "tool" || item.type !== "tool") {
      items.push(item);
      continue;
    }
    // 只认同一会话原生调用 ID，保留本地工具参数、输出、状态和附件。
    items.push(item.name === "Tool" && native.name ? { ...item, name: native.name } : item);
    const files = nativeItems.get(item.id + ":files");
    if (files?.type === "file_change" && !ids.has(files.id)) items.push(files);
  }
  return { ...local, items };
}
