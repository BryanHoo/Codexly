import { TooltipLabel } from "./tooltip.js";
import { acpSubagentItemPrefix, type PendingRequest } from "@codexly/protocol";
import { Button } from "./button.js";
import { createPortal } from "react-dom";
import { FileText, Maximize2, Minimize2 } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentType,
} from "react";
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
type PlanReviewLabels = Readonly<{
  title: string;
  expand: string;
  restore: string;
  implement: string;
  revise: string;
}>;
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

function PlanPreview({
  title,
  labels,
  children,
}: {
  title: string;
  labels: PlanReviewLabels;
  children: ReactNode;
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const motion = useRef<Animation | null>(null);
  const restore = () => {
    const animation = motion.current;
    if (!animation || animation.playState === "idle") {
      setTrigger(null);
      return;
    }
    // 展开途中也能从当前位置收回，重复点击不会再次反转。
    if (animation.playbackRate < 0) return;
    animation.reverse();
    animation.onfinish = animation.oncancel = () => {
      setTrigger(null);
    };
  };
  // 挂在当前会话的滚动容器内，随中栏和输入框尺寸变化，避免跨分栏覆盖。
  const host = trigger?.closest<HTMLElement>('[data-slot="message-scroller"]');
  useLayoutEffect(() => {
    const node = panel.current;
    if (!host || !node || !trigger) return;
    // 以卡片上沿为起点，消息区裁掉下方溢出部分，避免逐帧改变高度导致正文重排。
    if (
      typeof node.animate === "function" &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      const card = trigger.closest("[data-ai-plan-card]") ?? trigger;
      const offset = Math.max(
        0,
        card.getBoundingClientRect().top - host.getBoundingClientRect().top,
      );
      motion.current = node.animate(
        [{ transform: `translateY(${String(offset)}px)` }, { transform: "translateY(0)" }],
        { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
      );
    }
    // 仅暂停被遮住的消息和滚动按钮，保留输入框及侧栏的键盘操作。
    const covered = host.querySelectorAll<HTMLElement>(
      ':scope > [data-slot="message-scroller-viewport"]:not([inert]), :scope > [data-slot="message-scroller-button"]:not([inert])',
    );
    covered.forEach((node) => {
      node.inert = true;
    });
    return () => {
      const animation = motion.current;
      if (animation) {
        animation.onfinish = animation.oncancel = null;
        animation.cancel();
        motion.current = null;
      }
      covered.forEach((node) => {
        node.inert = false;
      });
      // 预览卸载后焦点可能已回到 body，若用户在输入框编辑则不抢焦点。
      if (document.activeElement === document.body || host.contains(document.activeElement)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [host, trigger]);
  return (
    <>
      <TooltipLabel tip={labels.expand}>
        <Button
          type="button"
          variant="ghost"
          size="icon-compact"
          className="shrink-0 text-muted-foreground"
          aria-label={labels.expand}
          aria-haspopup="dialog"
          onClick={(event) => {
            setTrigger(event.currentTarget);
          }}
        >
          <Maximize2 aria-hidden="true" className="size-4" />
        </Button>
      </TooltipLabel>
      {host &&
        createPortal(
          // 当前分栏内的非模态预览，保持侧栏和输入框可交互。
          <dialog
            open
            ref={panel}
            aria-label={title}
            className="absolute inset-0 z-30 m-0 flex size-full flex-col border-0 bg-dialog p-0 text-foreground"
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.defaultPrevented) return;
              event.stopPropagation();
              restore();
            }}
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-separator px-4 py-2">
              <FileText aria-hidden="true" className="size-4" />
              <h2 className="flex-1 text-heading font-semibold">{title}</h2>
              <TooltipLabel tip={labels.restore}>
                <Button
                  autoFocus
                  type="button"
                  variant="ghost"
                  size="icon-compact"
                  aria-label={labels.restore}
                  onClick={restore}
                >
                  <Minimize2 aria-hidden="true" className="size-4" />
                </Button>
              </TooltipLabel>
            </div>
            <div
              tabIndex={0}
              role="region"
              aria-label={title}
              className="min-h-0 flex-1 overflow-auto overscroll-contain focus-visible:outline-focus focus-visible:-outline-offset-2"
            >
              <div className="mx-auto max-w-4xl px-4 py-6 sm:px-8">{children}</div>
            </div>
          </dialog>,
          host,
        )}
    </>
  );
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
            <div className="flex items-center justify-between gap-2">
              <PlanHeader>
                <FileText aria-hidden="true" className="size-4 shrink-0" />
                <PlanTitle>{labels.plan}</PlanTitle>
              </PlanHeader>
              <PlanPreview key={request.requestId} title={labels.plan} labels={labels.planReview}>
                <PlanMarkdown mode="static">{plan}</PlanMarkdown>
              </PlanPreview>
            </div>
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
