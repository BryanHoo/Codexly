import { lazy, Suspense } from "react";
import { AgentLocaleProvider, type AgentTranslate } from "../agent/locale.js";
import { useAsyncQuestions, type QuestionClient } from "./use-async-questions.js";
import { createAsyncQuestionAnswerHandler } from "./async-question-answer-handler.js";
import { AsyncQuestionProvider } from "./async-question-session.js";

const Dock = lazy(() =>
  import("./async-question-dock.js").then((module) => ({ default: module.AsyncQuestionDock })),
);

type Answer = Parameters<typeof createAsyncQuestionAnswerHandler>[0];
type Props = Omit<Answer, "controller" | "requestScope"> & {
  client: QuestionClient;
  notifyActionError: (error: unknown) => void;
  t: AgentTranslate;
  projectId: string;
  taskId: string | undefined;
  session: {
    composerController: Answer["controller"];
    routeScope: string;
    turnControlsDisabled: boolean;
    state: string;
  };
};

export function AsyncQuestionComposer({
  client,
  notifyActionError,
  t,
  projectId,
  taskId,
  session,
  ...callbacks
}: Props) {
  const onAnswered = createAsyncQuestionAnswerHandler({
    ...callbacks,
    controller: session.composerController,
    requestScope: session.routeScope,
  });
  const questions = useAsyncQuestions(
    client,
    notifyActionError,
    projectId,
    taskId,
    onAnswered,
    session.state === "running" || session.state === "reconnecting",
  );
  if (questions.groups.length === 0) return null;
  return (
    <AgentLocaleProvider translate={t}>
      <AsyncQuestionProvider enabled={!session.turnControlsDisabled} submit={questions.answer}>
        <Suspense fallback={null}>
          <Dock
            groups={questions.groups}
            dismiss={questions.dismiss}
            dismissing={questions.dismissing}
          />
        </Suspense>
      </AsyncQuestionProvider>
    </AgentLocaleProvider>
  );
}
