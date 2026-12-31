import type {
  AnswerAsyncQuestionResponse,
  AgentTurn,
  AgentMessageAttachment,
  AgentPromptInput,
} from "@codexly/protocol";
import {
  getTaskStoreUserMessageIds,
  type AcceptedSteerPrompt,
  type QueueStoreState,
} from "./composer-queue-state.js";

export function createAsyncQuestionAnswerHandler({
  controller,
  requestScope,
  store,
  onDirectSubmission,
  onTurnStarted,
  onSteerAccepted,
}: Readonly<{
  controller: {
    isCurrentScope(scope: string): boolean;
    setIsSubmitting(value: boolean): void;
    setSubmittedTurnState(value: { scope: string; turnId: string }): void;
  };
  requestScope: string;
  store: { getState: () => QueueStoreState & { turnIds: readonly string[] } } | undefined;
  onDirectSubmission: (() => void) | undefined;
  onTurnStarted:
    | ((
        turn: AgentTurn,
        input: AgentPromptInput,
        attachments: readonly AgentMessageAttachment[],
      ) => void)
    | undefined;
  onSteerAccepted: (prompt: AcceptedSteerPrompt) => void;
}>) {
  return () => {
    // 发请求前记录已有用户消息，避免早于 HTTP 响应到达的事件被误算为旧消息。
    const state = store?.getState();
    const previousIds = new Map(
      state?.turnIds.map((id) => [id, getTaskStoreUserMessageIds(state, id)]),
    );
    return (result: AnswerAsyncQuestionResponse) => {
      // 路由切换后仅保留后端结果，不把旧任务的回答渲染到新任务。
      if (!controller.isCurrentScope(requestScope)) return;
      onDirectSubmission?.();
      if (result.turn !== null) {
        controller.setSubmittedTurnState({ scope: requestScope, turnId: result.turn.id });
        onTurnStarted?.(result.turn, result.input, []);
      } else {
        onSteerAccepted({
          id: result.messageId,
          files: [],
          skills: [],
          text: result.input.text,
          turnId: result.turnId,
          userMessageIds: previousIds.get(result.turnId) ?? [],
        });
      }
      // 回答回执已完成提交；先让真实回合接管起点，再释放本地计时。
      // 此路径不经过 submitPrompt 的 finally，否则终态清空 activeTurnId 后会重建尾部运行占位。
      controller.setIsSubmitting(false);
    };
  };
}
