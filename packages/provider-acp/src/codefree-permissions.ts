import * as acp from "@agentclientprotocol/sdk/unstable";
import type { NativeSession } from "./codefree-session.js";

export const codefreeApprovalId = "approval_policy";
const metadataKey = "codexly.acp.approvalPolicy";
const approvalChoices = [
  { value: "ask", name: "逐次审批" },
  { value: "auto", name: "自动批准待审批操作" },
  { value: "never", name: "无需审批" },
  { value: "reject", name: "拒绝待审批操作" },
] as const;
export type CodefreeApprovalPolicy = (typeof approvalChoices)[number]["value"];
export type CodefreeApprovalSource = () => { policy: CodefreeApprovalPolicy; changed: AbortSignal };

export function codefreeApprovalOption(session: NativeSession) {
  return {
    id: codefreeApprovalId,
    name: "审批策略",
    description: "处理 CodeFree O 发出的工具审批请求。原生规则决定哪些操作需要审批。",
    category: "permission",
    type: "select" as const,
    currentValue: codefreeApprovalPolicy(session.metadata?.[metadataKey]),
    options: [...approvalChoices],
  };
}

export function codefreeApprovalMetadata(session: NativeSession, value: string) {
  // 仅更新会话元数据。原生权限 PATCH 会追加规则，不能用它切换审批策略。
  return { ...session.metadata, [metadataKey]: codefreeApprovalPolicy(value) };
}

export function codefreeApprovalPolicy(value: unknown): CodefreeApprovalPolicy {
  return value === "auto" || value === "never" || value === "reject" ? value : "ask";
}

export interface CodefreePermissionRequest {
  id: string;
  permission: string;
  patterns: string[];
  always?: string[];
  tool?: { callID: string };
}

type Client = acp.AgentRequestContext<acp.PromptRequest>["client"];

/** 只回应原生已判定为 ask 的操作，自动审批只返回一次性授权。 */
export async function codefreePermissionReply(
  client: Client,
  sessionId: string,
  request: CodefreePermissionRequest,
  signal: AbortSignal,
  approval?: CodefreeApprovalSource,
): Promise<"once" | "always" | "reject"> {
  const canRemember = !!request.always?.length;
  const isCancelled = () => signal.aborted;
  while (!isCancelled()) {
    const { policy, changed } = approval?.() ?? { policy: "ask", changed: signal };
    if (policy === "reject") return "reject";
    if (policy === "auto" || policy === "never") return "once";
    const decision = await client
      .request(
        acp.methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: {
            toolCallId: request.tool?.callID ?? request.id,
            title: [request.permission, ...request.patterns].join(" "),
          },
          options: [
            { optionId: "once", kind: "allow_once", name: "允许一次" },
            ...(canRemember
              ? [{ optionId: "always", kind: "allow_always" as const, name: "始终允许" }]
              : []),
            { optionId: "reject", kind: "reject_once", name: "拒绝" },
          ],
        },
        { cancellationSignal: AbortSignal.any([signal, changed]), stopWaitingOnCancel: true },
      )
      .catch(() => undefined);
    if (isCancelled()) return "reject";
    if (decision?.outcome.outcome === "selected") {
      const { optionId } = decision.outcome;
      return optionId === "once" || (optionId === "always" && canRemember) ? optionId : "reject";
    }
    // 策略切换撤回原 ACP 审批卡片，同一个原生工具请求按最新值继续处理。
    if (!changed.aborted) return "reject";
  }
  return "reject";
}
