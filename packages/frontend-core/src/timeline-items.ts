import type { SubagentContextEntry, SubagentTurn } from "./subagents.js";
import type { AgentTurn } from "@codexly/protocol";
import { isHiddenFromRootTimeline } from "./acp-subagent-presentation.js";
import { hasPromptTurnFinished } from "./prompt-delivery.js";

type TimelineStores = ReadonlyMap<string, { peek(): { id: string; type: string; role?: string } }>;

/** 提前排除子会话正文和重复的控制记录，主会话的复制、分支及文件统计共用相同边界。 */
export function rootTimelineKeys(
  keys: readonly string[] | undefined,
  stores: TimelineStores,
  delegation: SubagentTurn | undefined,
) {
  return (keys ?? []).filter((key) => {
    if (key === delegation?.anchor) return true;
    if (delegation?.hidden.has(key)) return false;
    const item = stores.get(key)?.peek();
    return item === undefined || !isHiddenFromRootTimeline(item);
  });
}

// 上级委派可能先返回结果，子级仍在运行或等待审批。只有整棵委派树成功才随回合折叠。
function subagentCompleted(entry: SubagentContextEntry): boolean {
  return entry.status === "completed" && (entry.children?.every(subagentCompleted) ?? true);
}

export function timelineProcessKeys(
  keys: readonly string[],
  turn: Pick<AgentTurn, "status" | "processCursor">,
  delegation: SubagentTurn | undefined,
) {
  const processItemKeys = new Set(keys);
  // 分页仅替代原始过程项。委派卡片由主会话索引生成，展开时仍须在原位置渲染。
  const paginatedProcessItemKeys =
    turn.processCursor === undefined ? new Set<string>() : new Set(keys);
  if (
    turn.status === "completed" &&
    delegation?.anchor &&
    delegation.entries.every(subagentCompleted)
  )
    processItemKeys.add(delegation.anchor);
  return { processItemKeys, paginatedProcessItemKeys };
}

export type StoredTurnTimelineGroup =
  | Readonly<{ itemKey: string; type: "user" }>
  | Readonly<{ itemKeys: readonly string[]; key: string; type: "assistant" }>;

export function groupStoredTurnTimelineItems(
  itemKeys: readonly string[],
  itemStoresByKey: TimelineStores,
  hiddenItemKeys?: ReadonlySet<string>,
  subagentAnchor?: string,
): StoredTurnTimelineGroup[] {
  const groups: StoredTurnTimelineGroup[] = [];
  let assistantItemKeys: string[] = [];

  const flushAssistantItems = () => {
    const firstAssistantItemKey = assistantItemKeys[0];
    if (firstAssistantItemKey === undefined) {
      return;
    }
    groups.push({ itemKeys: assistantItemKeys, key: firstAssistantItemKey, type: "assistant" });
    assistantItemKeys = [];
  };

  for (const itemKey of itemKeys) {
    if (hiddenItemKeys?.has(itemKey) === true) {
      continue;
    }
    const item = itemStoresByKey.get(itemKey)?.peek();
    if (itemKey !== subagentAnchor && item && isHiddenFromRootTimeline(item)) continue;
    if (item?.type === "review" || (item?.type === "message" && item.role === "user")) {
      flushAssistantItems();
      groups.push({ itemKey, type: "user" });
      continue;
    }
    assistantItemKeys.push(itemKey);
  }
  flushAssistantItems();
  return groups;
}

// 只折叠会切断助手分组的用户引导，助手过程项继续作为稳定的分组锚点。
export function groupVisibleTimelineItems(
  keys: readonly string[],
  stores: TimelineStores,
  collapsedProcess?: ReadonlySet<string>,
  subagentAnchor?: string,
) {
  const hidden =
    collapsedProcess &&
    new Set(
      [...collapsedProcess].filter((key) => {
        const item = stores.get(key)?.peek();
        return item?.type === "message" && item.role === "user";
      }),
    );
  return groupStoredTurnTimelineItems(keys, stores, hidden, subagentAnchor);
}

// 终态释放占位。已知回合内展示提示，避免虚拟列表页脚重复测量和滚动。
export function submissionPlacement(
  status: AgentTurn["status"] | undefined,
  keys: readonly string[] | undefined,
  stores: TimelineStores,
  hasPrompt: boolean,
) {
  if (hasPromptTurnFinished(status)) return undefined;
  if (status === undefined || (!keys?.length && !hasPrompt)) return "footer";
  const groups = groupStoredTurnTimelineItems(keys ?? [], stores);
  return groups.some((group) => group.type === "assistant") &&
    (!hasPrompt || groups.some((group) => group.type === "user"))
    ? undefined
    : "turn";
}
