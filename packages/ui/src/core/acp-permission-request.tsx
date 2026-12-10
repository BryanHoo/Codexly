import { TooltipLabel } from "./tooltip.js";
import { acpSubagentItemPrefix, type PendingRequest } from "@codexly/protocol";
import { FileText } from "lucide-react";
import { useEffect, useMemo, useState, type ComponentType } from "react";
import { v4 as createUuid } from "uuid";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
} from "../agent/confirmation.js";
import { Plan, PlanContent, PlanHeader, PlanTitle } from "../agent/plan.js";

type Request = Extract<PendingRequest, { type: "tool_approval" }>;
type PermissionOption = NonNullable<Request["acpOptions"]>[number];
type PlanReviewLabels = Readonly<{ title: string; implement: string; revise: string }>;
interface Resolution {
  decision: "allow" | "deny";
  optionId: string;
}
interface Attempt {
  fingerprint: string;
  key: string;
}

function readPlanReview({ acpSubagent, itemId, input }: Request): string | undefined {
  const sessionPrefix = acpSubagent ? acpSubagentItemPrefix(acpSubagent.sessionId) : "";
  // Codex 以固定的工具 ID 标记计划评审；普通工具也可能使用名为 plan 的参数。
  if (!itemId.startsWith(`${sessionPrefix}acp:tool:plan-review:`)) return undefined;
  if (!input || typeof input !== "object" || !("plan" in input)) return undefined;
  return typeof input.plan === "string" && input.plan.trim() ? input.plan : undefined;
}

function permissionOptionLabel(option: PermissionOption, planReview?: PlanReviewLabels): string {
  // 只有 Codex 计划评审中语义匹配的固定选项才使用应用译文，提交仍使用原始选项。
  if (planReview && option.optionId === "implement_plan" && option.kind === "allow_once")
    return planReview.implement;
  if (planReview && option.optionId === "revise_plan" && option.kind === "reject_once")
    return planReview.revise;
  return option.name;
}

/** ACP 选项始终逐项呈现；kind 仅决定按钮语气，授权范围以原始 optionId 为准。 */
export function AcpPermissionRequest({
  request,
  interactive,
  onResolve,
  onError,
  onSuccess,
  labels,
  PlanMarkdown,
}: Readonly<{
  request: Request;
  interactive: boolean;
  onResolve: (request: Request, resolution: Resolution, idempotencyKey: string) => Promise<unknown>;
  onError: (error: unknown) => void;
  onSuccess: () => void;
  labels: {
    title: string;
    expired: string;
    waiting: string;
    plan: string;
    planReview: PlanReviewLabels;
  };
  PlanMarkdown: ComponentType<{ children: string; mode: "static" }>;
}>) {
  const scope = useMemo(
    () => ({
      active: true,
      busy: false,
      attempt: undefined as Attempt | undefined,
    }),
    [
      request.projectId,
      request.taskId,
      request.turnId,
      request.itemId,
      request.requestId,
      request.createdAt,
    ],
  );
  const [submission, setSubmission] = useState<{ scope: object; pending: boolean }>();
  const submitting = submission?.scope === scope && submission.pending;
  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
    };
  }, [scope]);
  const disabled = !interactive || request.status !== "pending" || submitting;
  const isActive = () => scope.active;
  const resolve = async (option: PermissionOption) => {
    if (disabled || scope.busy || !scope.active) return;
    // 同步占用先于 React 更新，双击、Enter 和触控不会并发提交两个授权。
    scope.busy = true;
    const resolution: Resolution = {
      decision: option.kind === "allow_once" || option.kind === "allow_always" ? "allow" : "deny",
      optionId: option.optionId,
    };
    const fingerprint = JSON.stringify(resolution);
    const attempt =
      scope.attempt?.fingerprint === fingerprint
        ? scope.attempt
        : { fingerprint, key: createUuid() };
    scope.attempt = attempt;
    setSubmission({ scope, pending: true });
    try {
      await onResolve(request, resolution, attempt.key);
      // 成功后由权威事件撤下卡片；响应与事件间隙继续锁住，禁止重复选择。
      if (isActive()) onSuccess();
    } catch (error) {
      scope.busy = false;
      if (isActive()) {
        setSubmission({ scope, pending: false });
        onError(error);
      }
    }
  };
  if (request.status === "resolved") return null;
  const plan = readPlanReview(request);
  const planReview = plan === undefined ? undefined : labels.planReview;
  return (
    <Confirmation
      approval={{ id: request.requestId }}
      state={
        request.status === "expired"
          ? "approval-expired"
          : submitting
            ? "approval-submitting"
            : "approval-requested"
      }
    >
      <ConfirmationTitle>{planReview?.title ?? labels.title}</ConfirmationTitle>
      {request.acpSubagent ? (
        <TooltipLabel tip={request.acpSubagent.sessionId}>
          <p className="break-words px-3 text-label text-muted-foreground">
            {request.acpSubagent.title ?? request.acpSubagent.sessionId}
          </p>
        </TooltipLabel>
      ) : null}
      <ConfirmationRequest>
        {plan === undefined ? (
          <pre className="whitespace-pre-wrap font-mono text-meta">
            {JSON.stringify(request.input, null, 2)}
          </pre>
        ) : (
          <Plan defaultOpen>
            <PlanHeader>
              <FileText aria-hidden="true" className="size-4 shrink-0" />
              <PlanTitle>{labels.plan}</PlanTitle>
            </PlanHeader>
            <PlanContent className="my-1 pr-0">
              {/* 只限制计划正文的高度，审批按钮始终位于滚动区域外。 */}
              <div
                role="region"
                aria-label={labels.plan}
                tabIndex={0}
                className="max-h-[min(24vh,16rem)] overflow-y-auto overscroll-contain p-1 text-foreground focus-visible:outline-focus focus-visible:-outline-offset-2"
              >
                <PlanMarkdown mode="static">{plan}</PlanMarkdown>
              </div>
            </PlanContent>
          </Plan>
        )}
        {request.reason ? (
          <p className="mt-2 text-label text-muted-foreground">{request.reason}</p>
        ) : null}
      </ConfirmationRequest>
      {request.status === "expired" ? (
        <ConfirmationRejected>{labels.expired}</ConfirmationRejected>
      ) : (
        <>
          {!interactive ? (
            <p className="mt-2 text-label text-muted-foreground">{labels.waiting}</p>
          ) : null}
          <ConfirmationActions>
            {(request.acpOptions ?? []).map((option) => (
              <ConfirmationAction
                key={option.optionId}
                disabled={disabled}
                tone={
                  option.kind === "reject_once" || option.kind === "reject_always"
                    ? "danger"
                    : option.kind === "allow_once"
                      ? "primary"
                      : "neutral"
                }
                className="h-auto min-h-6 whitespace-normal text-left"
                onClick={() => {
                  void resolve(option);
                }}
              >
                {permissionOptionLabel(option, planReview)}
              </ConfirmationAction>
            ))}
          </ConfirmationActions>
        </>
      )}
    </Confirmation>
  );
}
