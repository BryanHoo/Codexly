import type { AnswerAsyncQuestionResponse } from "@codexly/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { AsyncQuestionGroup } from "@codexly/protocol";

interface Questions {
  data: readonly AsyncQuestionGroup[];
}
export interface QuestionClient {
  listAsyncQuestions(
    project: string,
    task: string,
    options: { signal: AbortSignal },
  ): Promise<Questions>;
  answerAsyncQuestion(
    project: string,
    task: string,
    id: string,
    answers: readonly string[],
  ): Promise<AnswerAsyncQuestionResponse>;
  dismissAsyncQuestions(project: string, task: string, ids: readonly string[]): Promise<Questions>;
}

export function useAsyncQuestions(
  client: QuestionClient,
  notifyActionError: (error: unknown) => void,
  projectId: string,
  taskId: string | undefined,
  onAnswered: () => (result: AnswerAsyncQuestionResponse) => void,
  isTaskRunning = false,
) {
  const queryClient = useQueryClient();
  const queryKey = ["async-questions", projectId, taskId];
  const [dismissing, setDismissing] = useState(false);
  const query = useQuery({
    queryKey,
    // 仅进入已创建的 Task 后读取，失败保持静默并等待事件或兜底刷新恢复。
    enabled: taskId !== undefined,
    queryFn: ({ signal }) => client.listAsyncQuestions(projectId, taskId ?? "", { signal }),
    // 事件通知承担即时更新；运行态及未投递完成的问题保留较快兜底，空闲时降低请求频率。
    refetchInterval: (query) =>
      isTaskRunning || (query.state.data?.data.length ?? 0) > 0 ? 10_000 : 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
    retry: false,
  });
  const answer = async (id: string, answers: readonly string[]) => {
    if (taskId === undefined) return false;
    const accept = onAnswered();
    try {
      const result = await client.answerAsyncQuestion(projectId, taskId, id, answers);
      await queryClient.cancelQueries({ queryKey });
      // 后台返回投递完成后的权威集合，浏览器只更新渲染缓存。
      queryClient.setQueryData(queryKey, result.questions);
      accept(result);
      return true;
    } catch (error) {
      // 失败也刷新：其他页面可能已经处理，或后端正在保留未知投递结果。
      notifyActionError(error);
      await queryClient.invalidateQueries({ queryKey });
      throw error;
    }
  };
  const dismiss = async (ids: readonly string[]) => {
    if (taskId === undefined || dismissing || ids.length === 0) return;
    setDismissing(true);
    try {
      // 后台在单次事务中批量关闭当前展示的 ID，不影响同时出现的新问题。
      const questions = await client.dismissAsyncQuestions(projectId, taskId, ids);
      // 与回答保持相同的写入屏障，旧的在途查询不能覆盖已经关闭后的集合。
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, questions);
    } catch (error) {
      notifyActionError(error);
      await queryClient.invalidateQueries({ queryKey });
    } finally {
      setDismissing(false);
    }
  };
  return {
    groups: query.data?.data ?? [],
    answer,
    dismiss,
    dismissing,
  };
}
