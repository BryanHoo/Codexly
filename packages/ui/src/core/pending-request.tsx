import { TooltipLabel } from "./tooltip.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { UserInputQuestionnaire } from "./user-input-questionnaire.js";
import type { PendingApprovalDecision, PendingRequest } from "@codexly/protocol";
import { SubagentRequest } from "../agent/subagent-group.js";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
  type ConfirmationState,
} from "../agent/confirmation.js";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import {
  PendingRequestProvider,
  usePendingRequestActions,
  type PendingRequestActions,
} from "./pending-request-context.js";
import {
  FileSystemPermissionDetails,
  PermissionApprovalRequestCard,
} from "./permission-approval-request.js";
import {
  resolvePendingRequestAttempt,
  type PendingRequestResolutionAttempt,
  type PendingRequestResolveHandler,
} from "./pending-request-context.js";

export { resolvePendingRequestAttempt } from "./pending-request-context.js";
export type { PendingRequestResolution } from "./pending-request-context.js";

// 仅匹配到相应请求才加载表单或插件详情，普通对话不用下载问卷、弹窗与外链确认组件。
const AcpPermissionRequest = lazy(() =>
  import("./acp-permission-request.js").then((module) => ({
    default: module.AcpPermissionRequest,
  })),
);
const McpElicitationRequestCard = lazy(() =>
  import("./mcp-elicitation-request.js").then((module) => ({
    default: module.McpElicitationRequestCard,
  })),
);
const PluginInstallSuggestionCard = lazy(() =>
  import("./plugin-install-suggestion-card.js").then((module) => ({
    default: module.PluginInstallSuggestionCard,
  })),
);

type PendingRequestCardProps = Readonly<{
  interactive: boolean;
  onResolve: PendingRequestResolveHandler;
  request: PendingRequest;
}>;

type ApprovalRequest = Extract<
  PendingRequest,
  {
    type: "command_approval" | "file_change_approval" | "terminal_input_approval" | "tool_approval";
  }
>;
type CommandApprovalRequest = Extract<PendingRequest, { type: "command_approval" }>;
type UserInputRequest = Extract<PendingRequest, { type: "user_input" }>;

function approvalState(request: PendingRequest, submitting: boolean): ConfirmationState {
  if (request.status === "expired") return "approval-expired";
  if (request.status === "resolved") return "approval-resolved";
  return submitting ? "approval-submitting" : "approval-requested";
}

function formatNetworkProtocol(
  protocol: NonNullable<CommandApprovalRequest["networkAccess"]>["protocol"],
) {
  switch (protocol) {
    case "http":
      return "HTTP";
    case "https":
      return "HTTPS";
    case "socks5Tcp":
      return "SOCKS5 TCP";
    case "socks5Udp":
      return "SOCKS5 UDP";
  }
}

function ApprovalRequestCard({
  interactive,
  onResolve,
  request,
}: Omit<PendingRequestCardProps, "request"> & { request: ApprovalRequest }) {
  const { t, notifyActionError, notifyActionSuccess } = usePendingRequestActions();
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState<PendingRequestResolutionAttempt>();
  const allowButtonRef = useRef<HTMLButtonElement>(null);
  const resolutionLockRef = useRef(createAsyncActionLock());
  const networkAccess = request.type === "command_approval" ? request.networkAccess : null;
  const title =
    request.type === "terminal_input_approval" ||
    (request.type === "command_approval" && request.kind === "write_stdin")
      ? t("pending.terminalInputApproval")
      : request.type === "tool_approval"
        ? `${t("pending.toolApproval")}: ${request.toolName}`
        : networkAccess !== null
          ? t("pending.networkApproval")
          : request.type === "command_approval"
            ? t("pending.commandApproval")
            : t("pending.fileChangeApproval");
  const detail =
    request.type === "terminal_input_approval"
      ? request.stdin
      : request.type === "tool_approval"
        ? JSON.stringify(request.input, null, 2)
        : networkAccess !== null
          ? `${formatNetworkProtocol(networkAccess.protocol)}\n${networkAccess.host}`
          : request.type === "command_approval"
            ? [request.command, formatDisplayPath(request.cwd)].filter(Boolean).join("\n")
            : (formatDisplayPath(request.grantRoot) ?? t("pending.fileChangeFallback"));
  const canSubmit = interactive && request.status === "pending" && !submitting;
  const canFocusAllow =
    request.type !== "tool_approval" && canSubmit && request.availableDecisions.includes("allow");

  useEffect(() => {
    if (canFocusAllow) {
      // 进入待审批 Task 或当前请求变为队首时聚焦“允许”，让 Enter 可直接确认。
      allowButtonRef.current?.focus();
    }
  }, [canFocusAllow, request.requestId]);

  const resolve = (decision: PendingApprovalDecision) =>
    resolutionLockRef.current.run(async () => {
      if (!canSubmit) return;
      const resolution = { decision } as const;
      // 同一决策失败重试时保留原 Key，用户改选决策后才创建新 Key。
      const nextAttempt = resolvePendingRequestAttempt(attempt, resolution);
      setAttempt(nextAttempt);
      setSubmitting(true);
      try {
        await onResolve(request, resolution, nextAttempt.key);
        notifyActionSuccess({ result: "approval" });
      } catch (error) {
        notifyActionError(error);
        setSubmitting(false);
      }
    });

  return (
    <Confirmation approval={{ id: request.requestId }} state={approvalState(request, submitting)}>
      <ConfirmationTitle>{title}</ConfirmationTitle>
      <ConfirmationRequest>
        {request.type === "terminal_input_approval" ? (
          <div className="mb-2 flex min-w-0 items-center gap-3 text-label text-muted-foreground">
            <span className="shrink-0">
              {t("pending.terminalSession", { processId: request.processId })}
            </span>
            <TooltipLabel tip={formatDisplayPath(request.cwd)}>
              <span className="min-w-0 truncate">{formatDisplayPath(request.cwd)}</span>
            </TooltipLabel>
          </div>
        ) : null}
        <pre className="whitespace-pre-wrap font-mono text-meta">{detail}</pre>
        {request.type === "command_approval" && request.additionalPermissions != null ? (
          <div className="mt-3 space-y-2 border-t border-border pt-2">
            <p className="text-label font-medium text-foreground">
              {t("pending.additionalPermissions")}
            </p>
            {request.additionalPermissions.network === null ? null : (
              <p className="text-label text-muted-foreground">{t("pending.networkPermission")}</p>
            )}
            {request.additionalPermissions.fileSystem === null ? null : (
              <div>
                <p className="text-label text-muted-foreground">
                  {t("pending.fileSystemPermission")}
                </p>
                <FileSystemPermissionDetails
                  permissions={request.additionalPermissions.fileSystem}
                />
              </div>
            )}
          </div>
        ) : null}
        {request.reason === null ? null : (
          <p className="mt-2 text-label text-muted-foreground">{request.reason}</p>
        )}
      </ConfirmationRequest>
      {request.status === "expired" ? (
        <ConfirmationRejected>{t("pending.expired")}</ConfirmationRejected>
      ) : (
        <>
          {!interactive ? (
            <p className="mt-2 text-label text-muted-foreground">{t("pending.previousPending")}</p>
          ) : null}
          <ConfirmationActions>
            {request.availableDecisions.includes("deny") ? (
              <ConfirmationAction
                disabled={!canSubmit}
                onClick={() => void resolve("deny")}
                tone="danger"
              >
                {t("pending.deny")}
              </ConfirmationAction>
            ) : null}
            {request.availableDecisions.includes("allow_for_session") ? (
              <ConfirmationAction
                disabled={!canSubmit}
                onClick={() => void resolve("allow_for_session")}
              >
                {t("pending.allowSession")}
              </ConfirmationAction>
            ) : null}
            {request.availableDecisions.includes("allow") ? (
              <ConfirmationAction
                disabled={!canSubmit}
                onClick={() => void resolve("allow")}
                ref={allowButtonRef}
                tone="primary"
              >
                {t("pending.allow")}
              </ConfirmationAction>
            ) : null}
          </ConfirmationActions>
        </>
      )}
    </Confirmation>
  );
}

function UserInputRequestCard({
  interactive,
  onResolve,
  request,
}: Omit<PendingRequestCardProps, "request"> & { request: UserInputRequest }) {
  const { t, notifyActionError, notifyActionSuccess } = usePendingRequestActions();
  const { qt } = usePendingRequestActions();
  const [submitting, setSubmitting] = useState(false);
  const [attempt, setAttempt] = useState<PendingRequestResolutionAttempt>();
  const resolutionLockRef = useRef(createAsyncActionLock());
  const submit = (answers: Record<string, string[]>) =>
    resolutionLockRef.current.run(async () => {
      if (!interactive || request.status !== "pending" || submitting) return;
      setSubmitting(true);
      const resolution = { answers };
      const nextAttempt = resolvePendingRequestAttempt(attempt, resolution);
      setAttempt(nextAttempt);
      try {
        await onResolve(request, resolution, nextAttempt.key);
        notifyActionSuccess({ result: "reply" });
      } catch (error) {
        notifyActionError(error);
        setSubmitting(false);
      }
    });

  if (request.status !== "pending") {
    return (
      <section className="w-full rounded-surface bg-control px-3.5 py-3 text-label text-muted-foreground">
        {request.status === "expired" ? t("pending.expired") : t("pending.processed")}
      </section>
    );
  }

  return (
    <UserInputQuestionnaire
      key={request.requestId}
      questions={request.questions}
      disabled={!interactive}
      submitting={submitting}
      onSubmit={(answers) => {
        void submit(answers);
      }}
      title={t("pending.inputRequired")}
      submitLabel={t("pending.submitAnswers")}
      collapse={qt("asyncQuestions.collapse")}
      expand={qt("asyncQuestions.expand")}
      otherLabel={(header) => t("pending.otherAnswer", { header })}
      feedback={!interactive ? t("pending.previousPending") : undefined}
      labels={{
        previous: qt("questionnaire.previous"),
        next: qt("questionnaire.next"),
        progress: (current, total) => qt("questionnaire.progress", { current, total }),
      }}
    />
  );
}

function hasExternalStatus(request: PendingRequest) {
  return (
    request.type === "mcp_elicitation" &&
    request.mode === "url" &&
    request.externalStatus !== undefined
  );
}

function RequestCard(props: PendingRequestCardProps) {
  // 已处理的普通请求只留在快照里对账。外部授权和插件安装仍有后续状态需要展示。
  if (
    props.request.status === "resolved" &&
    props.request.type !== "plugin_install_suggestion" &&
    !hasExternalStatus(props.request)
  ) {
    return null;
  }
  if (props.request.type === "tool_approval" && props.request.acpOptions !== undefined) {
    return (
      <Suspense fallback={null}>
        <AcpApprovalRequestCard {...props} request={props.request} />
      </Suspense>
    );
  }
  if (props.request.type === "user_input") {
    return (
      <UserInputRequestCard
        interactive={props.interactive}
        onResolve={props.onResolve}
        request={props.request}
      />
    );
  }
  if (props.request.type === "permissions_approval") {
    return (
      <PermissionApprovalRequestCard
        interactive={props.interactive}
        onResolve={props.onResolve}
        request={props.request}
      />
    );
  }
  if (props.request.type === "mcp_elicitation") {
    return (
      <Suspense fallback={null}>
        <McpElicitationRequestCard {...props} request={props.request} />
      </Suspense>
    );
  }
  if (props.request.type === "plugin_install_suggestion") {
    return (
      <Suspense fallback={null}>
        <PluginInstallSuggestionCard {...props} request={props.request} />
      </Suspense>
    );
  }
  return (
    <ApprovalRequestCard
      interactive={props.interactive}
      onResolve={props.onResolve}
      request={props.request}
    />
  );
}

function AcpApprovalRequestCard(
  props: PendingRequestCardProps & { request: Extract<PendingRequest, { type: "tool_approval" }> },
) {
  const { t, notifyActionError, notifyActionSuccess, LazyMessageResponse } =
    usePendingRequestActions();
  return (
    <AcpPermissionRequest
      {...props}
      labels={{
        title: `${t("pending.toolApproval")}: ${props.request.toolName}`,
        expired: t("pending.expired"),
        waiting: t("pending.previousPending"),
        plan: t("timeline.plan", { ns: "conversation" }),
        planReview: {
          title: t("pending.planReview.title"),
          expand: t("pending.planReview.expand"),
          restore: t("pending.planReview.restore"),
          implement: t("pending.planReview.implement"),
          revise: t("pending.planReview.revise"),
        },
      }}
      PlanMarkdown={LazyMessageResponse}
      onError={notifyActionError}
      onSuccess={() => {
        notifyActionSuccess({ result: "reply" });
      }}
    />
  );
}

type RequestState = readonly [
  readonly string[],
  Readonly<Record<string, PendingRequest>>,
  string | undefined,
];

// 审批是否可见、是否可点由同一份 Store 决定。只订阅请求和最近回合，流式输出不刷新输入框上方的卡片。
export function createPendingRequestViews<Store>(
  useRequestState: (store: Store) => RequestState,
  useActions: () => PendingRequestActions,
) {
  function PendingRequestCard(props: PendingRequestCardProps) {
    const actions = useActions();
    return (
      <PendingRequestProvider actions={actions}>
        <RequestCard {...props} />
      </PendingRequestProvider>
    );
  }

  function StorePendingRequestList({
    connected,
    store,
    onResolvePendingRequest,
    dock = false,
  }: {
    connected: boolean;
    store: Store;
    onResolvePendingRequest: PendingRequestResolveHandler;
    dock?: boolean;
  }) {
    const actions = useActions();
    const hasDismissed = actions.acpQuestionDismissals.useHasDismissed();
    const [ids, byId, latestTurnId] = useRequestState(store);
    const visible = ids.flatMap((id) => {
      const request = byId[id];
      if (!request || hasDismissed(request)) return [];
      if (
        request.status === "resolved" &&
        request.type !== "plugin_install_suggestion" &&
        !(
          hasExternalStatus(request) &&
          latestTurnId !== undefined &&
          request.turnId === latestTurnId
        )
      )
        return [];
      return [request];
    });
    if (visible.length === 0) return null;

    const first = visible.findIndex((request) => request.status === "pending");
    const cards = (
      <PendingRequestProvider actions={actions}>
        {visible.map((request, index) => (
          <SubagentRequest key={request.requestId} request={request}>
            <RequestCard
              interactive={connected && index === first}
              onResolve={onResolvePendingRequest}
              request={request}
            />
          </SubagentRequest>
        ))}
      </PendingRequestProvider>
    );
    return dock ? (
      <div
        data-slot="pending-request-dock"
        className="min-h-0 shrink-0 bg-content px-1 pb-2 max-[360px]:px-0 sm:px-5"
      >
        <div className="mx-auto max-h-[min(44vh,28rem)] w-full max-w-content space-y-2 overflow-y-auto overscroll-contain">
          {cards}
        </div>
      </div>
    ) : (
      cards
    );
  }
  function PendingRequestDock({
    store,
    connected,
    onResolve,
  }: {
    store: Store | undefined;
    connected: boolean;
    onResolve: PendingRequestResolveHandler;
  }) {
    return store === undefined ? null : (
      <StorePendingRequestList
        dock
        connected={connected}
        onResolvePendingRequest={onResolve}
        store={store}
      />
    );
  }
  return { PendingRequestCard, StorePendingRequestList, PendingRequestDock };
}
