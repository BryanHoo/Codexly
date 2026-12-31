import {
  parseElicitationUrl,
  type McpElicitationField,
  type PendingRequest,
} from "@codexly/protocol";
import { ExternalLink, Send } from "lucide-react";
import { Activity, useRef, useState } from "react";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
  type ConfirmationState,
} from "../agent/confirmation.js";
import { Questionnaire, type QuestionnaireLabels } from "./questionnaire.js";
import { AsyncQuestionnaireCard } from "./async-questionnaire-card.js";
import { Input } from "./input.js";
import {
  McpQuestionnaireField,
  type McpQuestionnaireContent,
  type McpQuestionnaireValue,
} from "./mcp-questionnaire-field.js";
import {
  CodexAsyncQuestionnaire,
  readCodexAsyncQuestions,
  type CodexAsyncQuestionLabels,
} from "./codex-async-questionnaire.js";

type Request = Extract<PendingRequest, { type: "mcp_elicitation" }>;
type FormRequest = Extract<Request, { mode: "form" }>;
type FormContent = McpQuestionnaireContent;
export type ElicitationAnswer =
  { action: "accept"; content?: FormContent } | { action: "cancel" | "decline" };

type Props = Readonly<{
  interactive: boolean;
  onDismiss?: () => Promise<void>;
  onResolve: (answer: ElicitationAnswer) => Promise<void>;
  onError: (error: unknown) => void;
  openUrl: (url: string) => void | Promise<void>;
  request: Request;
  questionnaireLabels: QuestionnaireLabels;
  asyncQuestionLabels: CodexAsyncQuestionLabels;
  labels: Readonly<{
    title: string;
    submit: string;
    cancel: string;
    decline: string;
    expired: string;
    inactive: string;
    unsupported: string;
    open: string;
    domain: string;
    url: string;
    suspicious: string;
    invalidUrl: string;
    opened: string;
    completed: string;
  }>;
}>;

function useResolution({ interactive, onDismiss, onResolve, onError, request }: Props) {
  const [submitting, setSubmitting] = useState(false);
  const [closed, setClosed] = useState(false);
  const locked = useRef(false);
  const closeRequested = useRef(false);
  const savingDismissal = useRef(false);
  const opened = useRef(false);
  const canSubmit = interactive && request.status === "pending" && !submitting;
  const resolve = async (answer: ElicitationAnswer, open?: () => void | Promise<void>) => {
    if (
      request.status !== "pending" ||
      locked.current ||
      (!interactive && !(answer.action === "cancel" && closeRequested.current))
    )
      return;
    locked.current = true;
    setSubmitting(true);
    try {
      // 打开动作始终由用户点击触发。回传失败后重试沿用原有同意，避免再次打开浏览器。
      if (open && !opened.current) {
        await open();
        opened.current = true;
      }
      await onResolve(answer);
    } catch (error) {
      locked.current = false;
      setSubmitting(false);
      if (closeRequested.current) {
        // 等在途回答结束再决定是否取消，避免并发提交两种回执。
        if (answer.action !== "cancel") {
          await resolve({ action: "cancel" });
          return;
        }
        if (onDismiss === undefined) {
          closeRequested.current = false;
          setClosed(false);
        }
      }
      onError(error);
    }
  };
  const close = () => {
    if (onDismiss !== undefined) {
      if (savingDismissal.current || closeRequested.current) return;
      savingDismissal.current = true;
      // 先确认关闭记录已交给本地存储；ACP 回传失败也不能恢复用户已移除的卡片。
      void onDismiss().then(
        () => {
          closeRequested.current = true;
          void resolve({ action: "cancel" });
        },
        (error: unknown) => {
          savingDismissal.current = false;
          onError(error);
        },
      );
      return;
    }
    closeRequested.current = true;
    setClosed(true);
    void resolve({ action: "cancel" });
  };
  return { canSubmit, close, closed, resolve, submitting };
}

function confirmationState(request: Request, submitting: boolean): ConfirmationState {
  if (request.status === "expired") return "approval-expired";
  if (request.status === "resolved") return "approval-resolved";
  return submitting ? "approval-submitting" : "approval-requested";
}

function initialFormContent(fields: readonly McpElicitationField[], acp: boolean): FormContent {
  const content: FormContent = {};
  for (const field of fields) {
    if (field.type === "boolean") {
      if (!acp || field.required || field.defaultValue !== null)
        content[field.id] = field.defaultValue ?? false;
    } else if (field.type === "multi_select") {
      if (!acp || field.required || field.defaultValue.length)
        content[field.id] = field.defaultValue;
    } else if (field.defaultValue !== null) content[field.id] = field.defaultValue;
  }
  return content;
}

function updateFormAnswer(
  current: FormContent,
  id: string,
  value: McpQuestionnaireValue | undefined,
  clear?: string,
): FormContent {
  // 取消选择时省略可选字段。单选项与自定义答案互斥，多选允许两者共存。
  if (value === undefined) {
    const { [id]: _cleared, ...remaining } = current;
    return remaining;
  }
  if (clear !== undefined) {
    const { [clear]: _cleared, ...remaining } = current;
    return { ...remaining, [id]: value };
  }
  return { ...current, [id]: value };
}

function FormCard(props: Props & { request: FormRequest }) {
  const { request, interactive, labels, questionnaireLabels, asyncQuestionLabels } = props;
  const { canSubmit, close, closed, resolve, submitting } = useResolution(props);
  const [content, setContent] = useState(() =>
    initialFormContent(request.fields, request.acp === true),
  );
  if (closed) return null;
  const sessionQuestion = request.acp === true;
  const fieldsById = new Map(request.fields.map((field) => [field.id, field]));
  const notes = new Map<string, Extract<McpElicitationField, { type: "string" }>>();
  const noteIds = new Set<string>();
  // 原生选项与自由答案是独立协议字段。同一题只显示一步，保留每个字段的原始 ID。
  if (sessionQuestion) {
    for (const field of request.fields) {
      if (
        (field.type !== "select" && field.type !== "multi_select") ||
        !/^question_\d+$/u.test(field.id)
      )
        continue;
      const note = fieldsById.get(field.id + "_note");
      if (
        !field.required &&
        note?.type === "string" &&
        !note.required &&
        note.format === null &&
        note.title === note.id
      ) {
        notes.set(field.id, note);
        noteIds.add(note.id);
      }
    }
  }
  const expired = request.status === "expired";
  const questions = request.fields.filter(({ id }) => !noteIds.has(id));
  const message =
    questions.map(({ title }) => title).join("\n") === request.message
      ? undefined
      : request.message;
  const form = (
    <Questionnaire
      disabled={!interactive}
      submitting={submitting}
      labels={questionnaireLabels}
      title={request.formTitle}
      description={[message, request.formDescription].filter(Boolean).join("\n")}
      submitLabel={
        sessionQuestion ? (
          <>
            <Send aria-hidden="true" className="size-3.5" />
            {asyncQuestionLabels.send}
          </>
        ) : (
          labels.submit
        )
      }
      submitDisabled={!canSubmit}
      onSubmit={() => void resolve({ action: "accept", content })}
      feedback={!interactive ? labels.inactive : undefined}
      items={questions.map((field) => {
        const value = Object.hasOwn(content, field.id) ? content[field.id] : undefined;
        const count = Array.isArray(value) ? value.length : 0;
        const note = notes.get(field.id);
        const noteValue = note ? content[note.id] : undefined;
        const noteText = typeof noteValue === "string" ? noteValue : "";
        const minimum =
          field.type === "multi_select"
            ? (field.minimum ?? (field.required && !request.acp ? 1 : 0))
            : 0;
        const multiComplete =
          field.type === "multi_select" && (value !== undefined || field.required)
            ? count >= minimum && (field.maximum === null || count <= field.maximum)
            : undefined;
        return {
          id: field.id,
          title: field.title,
          description: field.description,
          complete: note
            ? multiComplete !== false &&
              (count > 0 || typeof value === "string" || noteText.trim() !== "")
            : multiComplete,
          content: (
            <>
              <McpQuestionnaireField
                field={field}
                controlPrefix={request.requestId}
                value={value}
                inlineChoices={sessionQuestion && (field.required || note !== undefined)}
                onChange={(next) => {
                  setContent((current) =>
                    updateFormAnswer(
                      current,
                      field.id,
                      next,
                      field.type === "select" ? note?.id : undefined,
                    ),
                  );
                }}
              />
              {note ? (
                <Input
                  aria-label={asyncQuestionLabels.answer(field.title)}
                  placeholder={asyncQuestionLabels.other}
                  variant="compact"
                  className="h-7"
                  value={noteText}
                  maxLength={note.maxLength ?? undefined}
                  minLength={note.minLength ?? undefined}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    const next = text.trim() ? text : undefined;
                    setContent((current) =>
                      updateFormAnswer(
                        current,
                        note.id,
                        next,
                        field.type === "select" ? field.id : undefined,
                      ),
                    );
                  }}
                />
              ) : null}
            </>
          ),
        };
      })}
      actions={
        <DismissActions
          canSubmit={canSubmit}
          labels={labels}
          resolve={resolve}
          cancel={!sessionQuestion}
        />
      }
    />
  );
  return (
    <AsyncQuestionnaireCard
      title={asyncQuestionLabels.title}
      label={asyncQuestionLabels.pending}
      collapse={asyncQuestionLabels.collapse}
      expand={asyncQuestionLabels.expand}
      close={
        sessionQuestion
          ? {
              label: asyncQuestionLabels.close,
              onClick: close,
            }
          : undefined
      }
    >
      {expired ? <p className="text-label text-muted-foreground">{labels.expired}</p> : form}
    </AsyncQuestionnaireCard>
  );
}

function DismissActions({
  canSubmit,
  labels,
  resolve,
  cancel = true,
}: {
  cancel?: boolean;
  canSubmit: boolean;
  labels: Props["labels"];
  resolve: (answer: ElicitationAnswer) => Promise<void>;
}) {
  return (
    <>
      {cancel ? (
        <ConfirmationAction
          disabled={!canSubmit}
          onClick={() => void resolve({ action: "cancel" })}
          type="button"
        >
          {labels.cancel}
        </ConfirmationAction>
      ) : null}
      <ConfirmationAction
        disabled={!canSubmit}
        onClick={() => void resolve({ action: "decline" })}
        tone="danger"
        type="button"
      >
        {labels.decline}
      </ConfirmationAction>
    </>
  );
}

function ConfirmationCard(props: Props) {
  const { request, labels, interactive, openUrl } = props;
  const { canSubmit, resolve, submitting } = useResolution(props);
  const externalUrl = request.mode === "url" ? parseElicitationUrl(request.url) : null;
  const suspicious =
    externalUrl &&
    (externalUrl.protocol !== "https:" ||
      externalUrl.hostname.split(".").some((label) => label.startsWith("xn--")));
  return (
    <Confirmation
      approval={{ id: request.requestId }}
      state={confirmationState(request, submitting)}
    >
      <ConfirmationTitle>{labels.title}</ConfirmationTitle>
      {request.mode === "url" && request.externalStatus ? (
        <ConfirmationRequest>
          <p role="status">
            {request.externalStatus === "opened" ? labels.opened : labels.completed}
          </p>
        </ConfirmationRequest>
      ) : (
        <>
          <ConfirmationRequest>
            <p>{request.message}</p>
            {request.mode === "url" ? (
              <dl className="mt-3 space-y-2 border-t border-separator pt-2.5">
                <div>
                  <dt className="text-meta text-muted-foreground">{labels.domain}</dt>
                  <dd dir="ltr" className="mt-0.5 break-all font-semibold text-foreground">
                    {externalUrl?.host ?? labels.invalidUrl}
                  </dd>
                </div>
                <div>
                  <dt className="text-meta text-muted-foreground">{labels.url}</dt>
                  <dd
                    dir="ltr"
                    className="mt-0.5 select-text break-all font-mono text-label text-foreground"
                  >
                    {request.url}
                  </dd>
                </div>
              </dl>
            ) : null}
            {suspicious ? (
              <p className="mt-2 text-label text-muted-foreground">{labels.suspicious}</p>
            ) : null}
            {request.mode === "unsupported" ? (
              <p className="mt-2 text-label text-muted-foreground">{labels.unsupported}</p>
            ) : null}
          </ConfirmationRequest>
          {request.status === "expired" ? (
            <ConfirmationRejected>{labels.expired}</ConfirmationRejected>
          ) : (
            <>
              {!interactive ? (
                <p className="mt-2 text-label text-muted-foreground">{labels.inactive}</p>
              ) : null}
              <ConfirmationActions>
                <DismissActions canSubmit={canSubmit} labels={labels} resolve={resolve} />
                {request.mode === "url" ? (
                  <ConfirmationAction
                    disabled={!canSubmit || !externalUrl}
                    tone="primary"
                    type="button"
                    onClick={() => {
                      if (externalUrl)
                        void resolve({ action: "accept" }, () => openUrl(externalUrl.href));
                    }}
                  >
                    <ExternalLink aria-hidden="true" />
                    {labels.open}
                  </ConfirmationAction>
                ) : null}
              </ConfirmationActions>
            </>
          )}
        </>
      )}
    </Confirmation>
  );
}

/** 两端共享问卷与同意界面，由宿主处理打开方式及回传格式。 */
export function ElicitationRequestCard(props: Props) {
  const { request } = props;
  if (request.mode === "form" && request.codexAsyncQuestion) {
    const questions = readCodexAsyncQuestions(request.fields, request.acp === true);
    if (questions) return <AsyncQuestionCard {...props} questions={questions} />;
  }
  return props.request.mode === "form" ? (
    <FormCard {...props} request={props.request} />
  ) : (
    <ConfirmationCard {...props} />
  );
}

function AsyncQuestionCard(
  props: Props & {
    questions: NonNullable<ReturnType<typeof readCodexAsyncQuestions>>;
  },
) {
  const { canSubmit, close, closed, resolve, submitting } = useResolution(props);
  const feedback =
    props.request.status === "expired"
      ? props.labels.expired
      : props.interactive
        ? undefined
        : props.labels.inactive;
  return (
    <Activity mode={closed ? "hidden" : "visible"}>
      <CodexAsyncQuestionnaire
        questions={props.questions}
        labels={props.asyncQuestionLabels}
        navigation={props.questionnaireLabels}
        disabled={!canSubmit}
        submitting={submitting}
        feedback={feedback}
        onSubmit={(content) => void resolve({ action: "accept", content })}
        onClose={close}
      />
    </Activity>
  );
}

export function isVisibleElicitationStatus(
  request: { type: string },
  latestTurnId: string | undefined,
): boolean {
  return (
    latestTurnId !== undefined &&
    "turnId" in request &&
    request.turnId === latestTurnId &&
    request.type === "mcp_elicitation" &&
    "mode" in request &&
    request.mode === "url" &&
    "externalStatus" in request &&
    request.externalStatus !== undefined
  );
}
