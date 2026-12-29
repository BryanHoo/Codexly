import type { AgentTurn } from "@codexly/protocol";

// 会话末尾可省略游标。历史分支需在回放时用原生回复 ID 确认游标，不能使用本地编号。
export function canForkReply(
  turn: Pick<AgentTurn, "status" | "acpBackground" | "forkable"> | undefined,
  engine: string | undefined,
  replyId: string | undefined,
  atEnd: boolean,
) {
  if (turn?.status !== "completed" || turn.acpBackground || !replyId) return false;
  if (atEnd) return true;
  if (engine === "acp-codefree-o" || engine === "acp-antigravity-acp") return false;
  if (engine !== "codex") return turn.forkable === true;
  return /^acp:message:assistant:(?!(?:local|segment)-[0-9]+$).+/.test(replyId);
}

export type TimelineTurnRow<Prompt> = Readonly<{
  id: string;
  isLast: boolean;
  hasNextSubmission: boolean;
  pending: boolean;
  submissionStartedAt?: string | undefined;
  prompt: Prompt | undefined;
}>;

export function getTimelineTurnRowKey(row: TimelineTurnRow<unknown>): string {
  return row.id;
}

export function areTimelineTurnRowsEqual(
  previous: TimelineTurnRow<unknown>,
  next: TimelineTurnRow<unknown>,
): boolean {
  return (
    previous.id === next.id &&
    previous.isLast === next.isLast &&
    previous.hasNextSubmission === next.hasNextSubmission &&
    previous.pending === next.pending &&
    previous.submissionStartedAt === next.submissionStartedAt &&
    previous.prompt === next.prompt
  );
}

/** 把提交状态限制在受影响的回合，行比较只需原生回合 ID 和显示状态。 */
export function describeTimelineTurnRows<Prompt>(
  turnIds: readonly string[],
  submissionTurnId: string | undefined,
  showPendingSubmission: boolean,
  showPendingInRow: boolean,
  prompt: Prompt | undefined,
  submissionStartedAt?: string,
): TimelineTurnRow<Prompt>[] {
  return turnIds.map((id, index) => {
    const isLast = index === turnIds.length - 1;
    const isSubmission = id === submissionTurnId;
    return {
      id,
      isLast,
      hasNextSubmission: !isLast || (showPendingSubmission && !isSubmission),
      pending: showPendingInRow && isSubmission,
      submissionStartedAt: isSubmission && showPendingSubmission ? submissionStartedAt : undefined,
      prompt: isSubmission ? prompt : undefined,
    };
  });
}
