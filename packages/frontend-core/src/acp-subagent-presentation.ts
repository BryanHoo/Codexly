import type { AgentItem, AgentItemStatus } from "@codexly/protocol";

type TimelineItem = Readonly<{ id: string; type: string; output?: unknown }>;

const childPrefix = "acp:child:";
export function isAcpSubagentItemId(id: string): boolean {
  return id.startsWith(childPrefix);
}

const taskHeader = /^<task id="ses_[\w-]+" state="completed">\n<task_result>\n/u;
const taskFooter = "\n</task_result>\n</task>";

// 旧版 CodeFree O 可能只保存了父工具回执。只剥离完整的原生外层，正文中的 ID 不参与路由。
export function codefreeTaskResult({
  input,
  output,
  status,
}: Extract<AgentItem, { type: "tool" }>) {
  if (
    status !== "completed" ||
    typeof output !== "string" ||
    typeof input !== "object" ||
    !input ||
    !("subagent_type" in input) ||
    !output.endsWith(taskFooter)
  )
    return;
  const header = taskHeader.exec(output);
  if (header) return output.slice(header[0].length, -taskFooter.length);
}

/** 子会话 ID 中的冒号已经编码，按完整前缀匹配，避免相似会话串读。 */
export function subagentPrefix(id: string) {
  const end = id.indexOf(":", childPrefix.length);
  return end > childPrefix.length ? id.slice(0, end + 1) : undefined;
}

// ACP 工具结果可能是原始文本，也可能是 SDK 的单段文本内容块。
function subagentToolText(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  const block: unknown = Array.isArray(output) && output.length === 1 ? output[0] : output;
  if (typeof block !== "object" || block === null) return;
  const content =
    "type" in block && block.type === "content" && "content" in block ? block.content : block;
  if (
    typeof content === "object" &&
    content !== null &&
    "type" in content &&
    content.type === "text" &&
    "text" in content &&
    typeof content.text === "string"
  )
    return content.text;
}

// 部分引擎会把启动回执再次编码成 JSON。只解析有界的小对象，绝不序列化完整工具输出。
export function delegationResult(item: Extract<AgentItem, { type: "tool" }>) {
  const result = codefreeTaskResult(item);
  if (result !== undefined) return { text: result };
  const { output } = item;
  const text = subagentToolText(output);
  let data = output;
  if (text && text.length <= 8192 && text.trimStart().startsWith("{")) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      return { text };
    }
  }
  if (data && typeof data === "object" && "metadata" in data) {
    const meta = data.metadata;
    const session =
      meta && typeof meta === "object" && "sessionID" in meta ? meta.sessionID : undefined;
    return {
      session: typeof session === "string" ? session : undefined,
      text: "output" in data ? subagentToolText(data.output) : undefined,
    };
  }
  return { text };
}

// Claude 申请 Agent 授权时提前发出 pending 工具，审批仍由独立请求展示。
// 无子工具的委派也会收到交接回执。仅核对整条固定回执和本轮已有会话，不从正文建立路由。
const claudeHandback =
  /^This agent's report was delivered to you as a message from "([^"\r\n]{1,1024})" \(its SubagentHandback call\)\. Read it there; it is not repeated here\.$/u;

export function isClaudeAgentReceipt(
  item: Extract<AgentItem, { type: "tool" }>,
  children: ReadonlySet<string>,
): boolean {
  if (!children.size || item.outputAttachments?.length) return false;
  const text = subagentToolText(item.output);
  if (!text) return false;
  if (item.status === "pending") {
    const input = item.input;
    return !!input && typeof input === "object" && "prompt" in input && input.prompt === text;
  }
  if (item.status !== "completed" || text.length > 2048) return false;
  const id = claudeHandback.exec(text.trim())?.[1];
  return !!id && children.has(id);
}

export function isAcpSubagentLaunchReceipt(item: TimelineItem): boolean {
  if (item.type !== "tool" || !item.id.includes("acp:tool:")) return false;
  return (
    subagentToolText(item.output)
      ?.trimStart()
      .startsWith("Async agent launched successfully. (This tool result is internal metadata") ??
    false
  );
}

/** 原始子会话记录只在详情里渲染；主对话按委派身份另建轻量入口。 */
export function isHiddenFromRootTimeline(item: TimelineItem): boolean {
  return (
    item.type === "acp_subagent" || isAcpSubagentItemId(item.id) || isAcpSubagentLaunchReceipt(item)
  );
}

export type SubagentStatus =
  | AgentItemStatus
  | "approval"
  | "answer"
  | "waiting"
  | "dispatched"
  | "idle"
  | "unknown"
  | "cancelled";

export function getAcpSubagentStatus(
  state: string | undefined,
  stopReason?: string,
  error?: string,
): SubagentStatus {
  if (state === "requires_action") return "waiting";
  if (state === "running") return "running";
  if (state === "idle") {
    if (stopReason === "cancelled") return "cancelled";
    if (error || stopReason === "error" || stopReason === "failed") return "failed";
    if (stopReason === "completed" || stopReason === "end_turn") return "completed";
    if (
      stopReason === "max_tokens" ||
      stopReason === "max_turn_requests" ||
      stopReason === "refusal"
    )
      return "interrupted";
    // 历史 idle 没有携带停止原因，不补猜成功；断线后的 unknown 也不是排队中。
    return "idle";
  }
  return "unknown";
}
