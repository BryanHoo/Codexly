import type { AgentItem, AgentTurn } from "@codexly/protocol";

type ProcessMessage = Readonly<{
  type: string;
  role?: string;
  phase?: string;
  questions?: readonly unknown[];
}>;

type TimelineActivity = Extract<AgentItem, { type: "activity" }>;

/** 压缩和瞬时活动在回合完成后归入执行过程，即使迟到或没有最终答复。 */
export function isCompactionOrTransientActivity(
  item: Readonly<{
    type: string;
    transient?: boolean;
  }>,
): boolean {
  return item.type === "compaction" || (item.type === "activity" && item.transient === true);
}

/** 瞬时活动运行期间只显示当前阶段；回合结束后在折叠过程中恢复，并以回合终态消除残留转圈。 */
export function resolveTimelineActivityStatus(
  item: Pick<TimelineActivity, "status" | "transient">,
  turnStatus: AgentTurn["status"],
): TimelineActivity["status"] {
  const status = item.status ?? "completed";
  if (item.transient !== true) return status;
  if (turnStatus === "running") {
    return status === "pending" || status === "running" ? status : undefined;
  }
  // 原生历史可能没有活动完成事件；消除残留运行态，保留明确的失败或中断，不修改原始数据。
  return status === "pending" || status === "running" ? "completed" : status;
}

/** 完成的修改由回复末尾统一汇总；在分组前移除不可见行，避免空动画容器累积间距。 */
export function isInlineFileChangeVisible(status: string, turnStatus: string): boolean {
  return status === "completed"
    ? turnStatus === "running"
    : status === "pending" || status === "running";
}

/** 异步问题可能使用任意消息阶段，必须以非空 questions 识别，不能当作最终答复。 */
export function isAsyncQuestionMessage(item: ProcessMessage): boolean {
  return item.type === "message" && item.role === "assistant" && (item.questions?.length ?? 0) > 0;
}

/** ACP 推理摘要和工具始终属于执行过程，实时顺序与历史顺序不一致时也按条目身份归组。 */
export function isAcpTurnProcessItem(item: Pick<AgentItem, "id" | "type">): boolean {
  return (
    (item.type === "reasoning" && item.id.startsWith("acp:message:thought:")) ||
    (item.type === "tool" && item.id.startsWith("acp:tool:"))
  );
}

/** 完成态折叠与历史过程分页共用分类，避免展开后遗漏异步问题。 */
export function isAssistantProcessMessage(item: ProcessMessage, inferUnphased = false): boolean {
  return (
    item.type === "message" &&
    item.role === "assistant" &&
    ((inferUnphased && item.phase === undefined) ||
      item.phase === "commentary" ||
      isAsyncQuestionMessage(item))
  );
}

/** 原生阶段优先；ACP 未提供阶段时，以最后一条普通助手消息作为答复边界。 */
export function resolveFinalAnswerIndex(
  items: readonly ProcessMessage[],
  inferUnphased = false,
): number {
  const explicit = items.findLastIndex(
    (item) =>
      item.type === "message" &&
      item.role === "assistant" &&
      item.phase === "final_answer" &&
      !isAsyncQuestionMessage(item),
  );
  return explicit >= 0 || !inferUnphased
    ? explicit
    : items.findLastIndex(
        (item) =>
          item.type === "message" &&
          item.role === "assistant" &&
          item.phase === undefined &&
          !isAsyncQuestionMessage(item),
      );
}

/** 中断来源统一按回合终态处理；下一次提交前保留输出，之后连同未完成答复一起折叠。 */
export function resolveInterruptedTurnProcessItemIds(
  items: readonly { id: string; type: string; role?: string }[],
  status: string,
  hasNextSubmission: boolean,
): string[] | undefined {
  if (status !== "interrupted" && status !== "failed") return undefined;
  if (!hasNextSubmission) return [];
  // 保留用户输入和审核入口，文件变更及所有阶段的 Assistant 输出均可展开查看。
  return items.flatMap((item) =>
    item.type === "compaction" ||
    item.type === "review" ||
    (item.type === "message" && item.role === "user")
      ? []
      : [item.id],
  );
}

export function resolveCompletedTurnProcessItemIds(
  items: readonly AgentItem[],
  turnStatus: AgentTurn["status"],
  hasNextSubmission = false,
  independentFileDiffs = false,
  inferUnphased = false,
): string[] {
  const interruptedItems = resolveInterruptedTurnProcessItemIds(
    items,
    turnStatus,
    hasNextSubmission,
  );
  // 中断或失败后，独立差异也随下一次提交一起折叠，沿用共享的过程分类。
  if (interruptedItems !== undefined) return interruptedItems;
  if (turnStatus === "running") {
    return [];
  }
  const finalAnswerIndex = resolveFinalAnswerIndex(items, inferUnphased);
  // 保留首条提交入口。运行中追加的引导和问答回复只在完成后跟随过程折叠。
  const initialUserItem = items.find(
    (item) => item.type === "review" || (item.type === "message" && item.role === "user"),
  );

  return items.flatMap((item, index) => {
    if (isAcpTurnProcessItem(item)) return [item.id];
    if (isCompactionOrTransientActivity(item)) return [item.id];
    // 独立差异只在运行中直接展示；完成后统一收入过程，兼容无最终答复和迟到文件事件。
    if (independentFileDiffs && item.type === "file_change") return [item.id];
    // 问题始终属于完成态过程，包括没有最终答复或问题位于答复之后的回合。
    if (isAsyncQuestionMessage(item)) return [item.id];
    if (index >= finalAnswerIndex) return [];
    if (item.type === "message") {
      const steer = item.role === "user" && item !== initialUserItem;
      return steer || isAssistantProcessMessage(item, inferUnphased) ? [item.id] : [];
    }
    // File Change 继续由最终摘要统一展示。
    return item.type === "file_change" || item.type === "review" ? [] : [item.id];
  });
}
