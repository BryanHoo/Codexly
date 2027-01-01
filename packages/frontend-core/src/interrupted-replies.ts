import type { TaskEventItem } from "./task-event-model.js";

interface ReplyTurn {
  id: string;
  status: string;
  items: TaskEventItem[];
}

export type InterruptedReplyStorage = Pick<Storage, "getItem">;

// 中断终态可能只有空占位。保留已经显示的正文，不带入旧附件或其他过程信息。
export function mergeReplyItem<Item extends TaskEventItem>(
  status: string,
  current: Item,
  terminal: Item | undefined,
): Item {
  if (!terminal) return current;
  if (
    status !== "interrupted" ||
    terminal.type !== "message" ||
    terminal.role !== "assistant" ||
    terminal.text ||
    current.type !== "message" ||
    current.role !== "assistant" ||
    current.phase === "commentary" ||
    !current.text
  )
    return terminal;
  return {
    ...terminal,
    text: current.text,
    ...(current.phase === undefined ? {} : { phase: current.phase }),
  };
}

/** 新回合由宿主落盘。只读旧版本保存在本设备的中断正文，不能把它上传或替换非空历史。 */
export function restoreLegacyInterruptedReplies<Turn extends ReplyTurn>(
  identity: { projectId: string; taskId: string },
  storage: InterruptedReplyStorage | undefined,
  turns: Turn[],
): Turn[] {
  const key = (turnId: string) =>
    `codeagent.interrupted-reply.v1:${JSON.stringify([identity.projectId, identity.taskId, turnId])}`;
  function read(turnId: string): TaskEventItem[] {
    try {
      const raw = storage?.getItem(key(turnId));
      if (!raw) return [];
      const value: unknown = JSON.parse(raw);
      if (!Array.isArray(value)) return [];
      // 旧存储不是可信的附件或工具来源，只读取原来写入的纯文本字段。
      return value.flatMap((item: unknown): TaskEventItem[] => {
        if (
          typeof item !== "object" ||
          item === null ||
          !("id" in item) ||
          !("type" in item) ||
          !("role" in item) ||
          !("text" in item) ||
          typeof item.id !== "string" ||
          item.type !== "message" ||
          item.role !== "assistant" ||
          typeof item.text !== "string" ||
          !item.text
        )
          return [];
        const phase = "phase" in item ? item.phase : undefined;
        if (phase !== undefined && phase !== "final_answer" && phase !== "partial_answer")
          return [];
        return [
          {
            id: item.id,
            type: item.type,
            role: item.role,
            text: item.text,
            ...(phase === undefined ? {} : { phase }),
          },
        ];
      });
    } catch {
      return [];
    }
  }
  return turns.map((turn) => {
    if (turn.status !== "interrupted") return turn;
    const saved = read(turn.id);
    if (saved.length === 0) return turn;
    const byId = new Map(saved.map((item) => [item.id, item]));
    // 同 ID 的非空权威正文优先；空占位不能撤销已展示的中断正文。
    const items = turn.items.map((item) => {
      const retained = byId.get(item.id);
      byId.delete(item.id);
      return retained ? mergeReplyItem(turn.status, retained, item) : item;
    });
    return { ...turn, items: [...items, ...byId.values()] };
  });
}
