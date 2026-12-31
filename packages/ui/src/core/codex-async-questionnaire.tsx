import type { McpElicitationField } from "@codexly/protocol";
import { Send } from "lucide-react";
import { useId, useState } from "react";
import { AsyncQuestionnaireCard } from "./async-questionnaire-card.js";
import type { McpQuestionnaireContent } from "./mcp-questionnaire-field.js";
import { Questionnaire, type QuestionnaireLabels } from "./questionnaire.js";
import { QuestionnaireAnswer } from "./questionnaire-choice.js";

const OTHER_OPTION = "None of the above";

type Question = Readonly<{
  id: string;
  title: string;
  options: string[] | null;
  note?: { id: string; hasOtherOption: boolean };
}>;

export type CodexAsyncQuestionLabels = Readonly<{
  pending: string;
  title: string;
  send: string;
  other: string;
  answer: (question: string) => string;
  collapse: string;
  expand: string;
  close: string;
}>;

/** 共享宿主以 question_N 标识题目，有选项时另有 question_N_note 保存自由回答。 */
export function readCodexAsyncQuestions(
  fields: readonly McpElicitationField[],
  legacyAcp: boolean,
): Question[] | null {
  const byId = new Map(fields.map((field) => [field.id, field]));
  const questions: Question[] = [];
  let consumed = 0;
  for (const field of fields) {
    if (!/^question_\d+$/u.test(field.id)) continue;
    if (field.type === "string") {
      questions.push({ id: field.id, title: field.title, options: null });
      consumed += 1;
    } else if (field.type === "select") {
      const note = byId.get(`${field.id}_note`);
      const options = field.options
        .filter((option) => !legacyAcp || option.value !== OTHER_OPTION)
        .map((option) => option.value);
      // 仅旧适配器会插入“其他”占位。原生问题可恰好包含同名选项，自定义回答只提交备注。
      const hasOtherOption = options.length !== field.options.length;
      if (note?.type !== "string" || note.required || options.length === 0) return null;
      if (!hasOtherOption && field.required) return null;
      questions.push({
        id: field.id,
        title: field.title,
        options,
        note: { id: note.id, hasOtherOption },
      });
      consumed += 2;
    } else return null;
  }
  // 未识别的字段交给通用表单，避免新版协议的字段被静默丢弃。
  return questions.length > 0 && consumed === fields.length ? questions : null;
}

export function CodexAsyncQuestionnaire({
  questions,
  labels,
  navigation,
  disabled,
  submitting,
  feedback,
  onSubmit,
  onClose,
}: Readonly<{
  questions: readonly Question[];
  labels: CodexAsyncQuestionLabels;
  navigation: QuestionnaireLabels;
  disabled: boolean;
  submitting: boolean;
  feedback?: string | undefined;
  onSubmit: (content: McpQuestionnaireContent) => void;
  onClose: () => void;
}>) {
  const id = useId();
  const [answers, setAnswers] = useState(() =>
    questions.map((question) => ({ choice: question.options ? 0 : null, text: "" })),
  );
  const values = answers.map(({ choice, text }, index) =>
    choice === null ? text.trim() : (questions[index]?.options?.[choice] ?? ""),
  );
  const complete = values.every((value) => value.length > 0 && value.length <= 4000);

  function submit() {
    const content: McpQuestionnaireContent = {};
    questions.forEach((question, index) => {
      const value = values[index];
      if (value === undefined) return;
      // 只有旧表单声明了占位选项时才一并回传。
      if (question.note && answers[index]?.choice === null) {
        if (question.note.hasOtherOption) content[question.id] = OTHER_OPTION;
        content[question.note.id] = value;
      } else {
        content[question.id] = value;
      }
    });
    onSubmit(content);
  }

  return (
    <AsyncQuestionnaireCard
      title={labels.title}
      label={labels.pending}
      collapse={labels.collapse}
      expand={labels.expand}
      close={{ label: labels.close, onClick: onClose }}
    >
      <Questionnaire
        labels={navigation}
        disabled={disabled}
        submitting={submitting}
        submitDisabled={!complete}
        submitLabel={
          <>
            <Send aria-hidden="true" className="size-3.5" />
            {labels.send}
          </>
        }
        feedback={feedback}
        onSubmit={submit}
        items={questions.map((question, index) => ({
          id: question.id,
          title: question.title,
          complete: Boolean(values[index]),
          content: (
            <QuestionnaireAnswer
              name={`${id}-${question.id}`}
              options={question.options}
              choice={answers[index]?.choice ?? null}
              text={answers[index]?.text ?? ""}
              otherLabel={labels.other}
              answerLabel={labels.answer(question.title)}
              onChange={(patch) => {
                setAnswers((current) =>
                  current.map((answer, position) =>
                    position === index ? { ...answer, ...patch } : answer,
                  ),
                );
              }}
            />
          ),
        }))}
      />
    </AsyncQuestionnaireCard>
  );
}
