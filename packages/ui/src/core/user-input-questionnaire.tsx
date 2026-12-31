import type { PendingRequest } from "@codexly/protocol";
import { useId, useState, type ReactNode } from "react";
import { Input } from "./input.js";
import { AsyncQuestionnaireCard } from "./async-questionnaire-card.js";
import { Questionnaire, type QuestionnaireLabels } from "./questionnaire.js";
import { QuestionnaireChoice } from "./questionnaire-choice.js";

type Question = Extract<PendingRequest, { type: "user_input" }>["questions"][number];

/** 两端共用问卷草稿和答案校验，提交锁、失败提示和幂等 Key 由业务层负责。 */
export function UserInputQuestionnaire({
  questions,
  disabled,
  submitting,
  onSubmit,
  submitLabel,
  title,
  labels,
  collapse,
  expand,
  otherLabel,
  feedback,
}: Readonly<{
  questions: readonly Question[];
  disabled: boolean;
  submitting: boolean;
  onSubmit: (answers: Record<string, string[]>) => void;
  submitLabel: string;
  title: string;
  labels: QuestionnaireLabels;
  collapse: string;
  expand: string;
  otherLabel: (header: string) => string;
  feedback?: ReactNode;
}>) {
  const prefix = useId();
  // 问题 ID 由智能体提供，可能与 constructor 等原型属性同名。草稿按原 ID 索引，仅在提交时转为协议对象。
  const [answers, setAnswers] = useState(() => new Map<string, string[]>());
  const items = questions.map((question) => {
    const multiple = question.type === "choice" && question.multiSelect === true;
    const selected = answers.get(question.id) ?? [];
    const value = selected[0] ?? "";
    const update = (next: string[]) => {
      setAnswers((current) => new Map(current).set(question.id, next));
    };
    const fixed = question.options.some((option) => option.label === value);
    const custom = multiple
      ? (selected.find((entry) => !question.options.some((option) => option.label === entry)) ?? "")
      : fixed
        ? ""
        : value;
    return {
      id: question.id,
      answer: multiple || fixed ? selected : [value.trim()],
      title: question.prompt,
      description: question.header,
      complete: multiple ? selected.some((entry) => entry.trim() !== "") : value.trim() !== "",
      content: (
        <div className="space-y-1">
          {question.options.map((option) => (
            <QuestionnaireChoice
              key={option.label}
              name={`${prefix}-${question.id}`}
              value={option.label}
              description={option.description}
              type={multiple ? "checkbox" : "radio"}
              checked={multiple ? selected.includes(option.label) : value === option.label}
              onChange={(event) => {
                if (multiple)
                  update(
                    event.target.checked
                      ? [...selected, option.label]
                      : selected.filter((entry) => entry !== option.label),
                  );
                else update([option.label]);
              }}
            >
              {option.label}
            </QuestionnaireChoice>
          ))}
          {question.type === "short_text" || question.isOther ? (
            <Input
              aria-label={
                question.type === "short_text" ? question.prompt : otherLabel(question.header)
              }
              placeholder={
                question.isOther && question.options.length > 0
                  ? otherLabel(question.header)
                  : undefined
              }
              type={question.isSecret ? "password" : "text"}
              value={question.type === "short_text" ? value : custom}
              variant="compact"
              className="h-7"
              onChange={(event) => {
                if (multiple)
                  update([
                    ...selected.filter((entry) =>
                      question.options.some((option) => option.label === entry),
                    ),
                    ...(event.target.value ? [event.target.value] : []),
                  ]);
                else update([event.target.value]);
              }}
            />
          ) : null}
        </div>
      ),
    };
  });
  return (
    <AsyncQuestionnaireCard title={title} collapse={collapse} expand={expand}>
      <Questionnaire
        items={items}
        labels={labels}
        disabled={disabled}
        submitting={submitting}
        onSubmit={() => {
          onSubmit(Object.fromEntries(items.map(({ id, answer }) => [id, answer])));
        }}
        submitLabel={submitLabel}
        submitDisabled={items.some((item) => !item.complete)}
        feedback={feedback}
      />
    </AsyncQuestionnaireCard>
  );
}
