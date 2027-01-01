import type { AgentTurn } from "@codexly/protocol";
import { ACP_STEERING_MESSAGE_ID_PREFIX } from "@codexly/protocol/acp-capabilities";

export function isSubmissionOutcomeUnknown(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "SUBMISSION_OUTCOME_UNKNOWN"
  );
}

/** 已知回合的权威终态优先于本地占位，缺少助手输出也不能继续计时。 */
export function hasPromptTurnFinished(turnStatus: AgentTurn["status"] | undefined): boolean {
  return turnStatus !== undefined && turnStatus !== "running";
}

// 只依赖两端共有的消息字段，桌面和 Web 的 reasoning 等其他条目结构可以不同。
type DeliveryItem = Readonly<{
  id: string;
  type: string;
  role?: string;
  text?: string;
  identityAliases?: readonly string[];
  attachments?: readonly { id: string }[];
  skills?: readonly { name: string }[];
}>;

type DeliveredPrompt = Readonly<{
  messageId?: string;
  text: string;
  attachmentIds: readonly string[];
  skillNames: readonly string[];
}>;

function sameValues(expected: readonly string[], actual: readonly string[]): boolean {
  if (expected.length !== actual.length) return false;
  if (expected.every((value, index) => value === actual[index])) return true;
  // 旧运行时允许重排，重复技能名或附件 ID 的次数仍要逐一对应。
  const sorted = [...expected].sort();
  return [...actual].sort().every((value, index) => value === sorted[index]);
}

/** 引导与异步回答共用确认规则：仅由本次输入的真实用户消息或回合终态解除等待。 */
export function hasPromptDeliveryFinished(
  previousUserMessageIds: readonly string[],
  items: readonly DeliveryItem[],
  turnStatus: AgentTurn["status"] | undefined,
  prompt: DeliveredPrompt,
): boolean {
  if (hasPromptTurnFinished(turnStatus)) return true;
  const previousIds = new Set(previousUserMessageIds);
  return items.some((item) => {
    if (item.type !== "message" || item.role !== "user" || typeof item.text !== "string")
      return false;
    // 历史快照可能换用原生 ID；旧消息的别名也不能被当成本次新回执。
    if (previousIds.has(item.id) || item.identityAliases?.some((id) => previousIds.has(id)))
      return false;
    if (prompt.messageId !== undefined) {
      // 历史快照可能把引导 ID 移到别名里。只要能识别发送身份，就不能用同文消息兜底。
      if (item.id === prompt.messageId || item.identityAliases?.includes(prompt.messageId))
        return true;
      if (
        item.id.startsWith(ACP_STEERING_MESSAGE_ID_PREFIX) ||
        item.identityAliases?.some((id) => id.startsWith(ACP_STEERING_MESSAGE_ID_PREFIX))
      )
        return false;
    }
    return (
      item.text.trim() === prompt.text.trim() &&
      sameValues(
        prompt.attachmentIds,
        (item.attachments ?? []).map(({ id }) => id),
      ) &&
      sameValues(
        prompt.skillNames,
        (item.skills ?? []).map(({ name }) => name),
      )
    );
  });
}

export function subscribeToPromptDeliveries<State, Prompt>(
  store: { getState(): State; subscribe(listener: (state: State) => void): () => void },
  prompts: readonly Prompt[],
  isFinished: (prompt: Prompt, state: State) => boolean,
  onFinished: (finished: ReadonlySet<Prompt>) => void,
): () => void {
  const reconcile = (state: State) => {
    // 正文增量也会通知订阅者，只有收到回执或回合结束时才分配集合并更新输入区。
    let finished: Set<Prompt> | undefined;
    for (const prompt of prompts) {
      if (isFinished(prompt, state)) (finished ??= new Set()).add(prompt);
    }
    if (finished !== undefined) onFinished(finished);
  };
  // 首次订阅和返回任务时，补查订阅前已经到达的回执。
  reconcile(store.getState());
  return store.subscribe(reconcile);
}
