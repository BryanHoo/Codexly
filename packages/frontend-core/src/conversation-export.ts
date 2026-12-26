/** 两端统一使用不含任务标题的安全建议名，兼容 Windows。 */
export function conversationExportName(): string {
  return "codexly-conversation-" + new Date().toISOString().replaceAll(/[:.]/gu, "-") + ".json";
}
