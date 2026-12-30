function failureKind(reason: string) {
  // 先看具体原因。额度用尽和请求过快都可能返回 429，断流消息也可能包含上游状态码。
  const status = /(?:^|\b(?:http|status(?: code)?)[ :]+)([45]\d\d)\b/iu.exec(reason)?.[1];
  if (
    /insufficient_quota|quota exceeded|exceeded your current quota|hit your usage limit|usage limit reached|额度已用尽|余额不足/iu.test(
      reason,
    )
  )
    return "quota";
  if (
    /context_length_exceeded|maximum context length|exceeds the context window|context window exceeded|prompt is too long|上下文.*超[出过]/iu.test(
      reason,
    )
  )
    return "context";
  if (
    status === "401" ||
    /authentication (?:required|failed)|unauthorized|invalid[_ ]api[_ ]key|incorrect api key|未登录|登录已过期/iu.test(
      reason,
    )
  )
    return "auth";
  if (status === "403" || /permission denied|access denied|forbidden|权限不足/iu.test(reason))
    return "permission";
  if (status === "429" || /rate[ _-]?limit|too many requests|请求过于频繁/iu.test(reason))
    return "rateLimit";
  if (status === "408" || status === "504" || /timed out|timeout|超时/iu.test(reason))
    return "timeout";
  if (
    /model_not_found|unknown model|model (?:is )?(?:not found|unavailable)|模型不可用/iu.test(
      reason,
    )
  )
    return "model";
  if (
    status === "502" ||
    status === "503" ||
    /service unavailable|overloaded|bad gateway|服务暂时不可用|服务繁忙/iu.test(reason)
  )
    return "unavailable";
  if (/stream disconnected before completion|事件流提前结束/iu.test(reason)) return "disconnected";
  if (/^(?:connection terminated|incoming transport closed)$/iu.test(reason))
    return "agentDisconnected";
  if (
    /connection (?:closed|reset)|error sending request|failed to fetch|network (?:error|is unreachable)|econnreset|econnrefused|连接断开|连接失败/iu.test(
      reason,
    )
  )
    return "connection";
  return "other";
}

export function describeTurnFailure(error: string, lastMessage = "") {
  const reason = error.trim();
  const internal = /^internal error$/iu.test(reason);
  const generic =
    internal ||
    !reason ||
    reason === "Agent 回合未能完整执行" ||
    reason === "未收到智能体的执行结果";
  // 旧版 ACP 可能只在最后一条助手消息里给出错误。只合并独立的诊断行，保留用户引用、正文和附件。
  const text = lastMessage.trim();
  const legacy =
    generic &&
    /^(?:stream disconnected before completion:|unexpected status [45]\d\d\b|429 Too Many Requests\b|you've hit your usage limit\b|your input exceeds the context window\b)[^\r\n]*$/iu.test(
      text,
    );
  const fromMessage = legacy || (text !== "" && text === reason);
  if (generic && !legacy)
    return { kind: internal ? "internal" : "noReason", detail: "", fromMessage } as const;
  if (reason === "未能完整读取智能体的回复")
    return { kind: "readFailed", detail: "", fromMessage } as const;
  if (reason === "与智能体的连接已中断")
    return { kind: "agentDisconnected", detail: "", fromMessage } as const;
  if (reason === "未能向智能体发送请求")
    return { kind: "sendFailed", detail: "", fromMessage } as const;
  const detail = legacy ? text : reason;
  return { kind: failureKind(detail), detail, fromMessage } as const;
}
