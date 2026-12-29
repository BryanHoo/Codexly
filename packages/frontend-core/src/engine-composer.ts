import type { AgentTaskSnapshot } from "@codexly/protocol";

export function deriveComposerInputAvailability(
  state: "failed" | "idle" | "reconnecting" | "running" | "submitting",
  writeAccess?: AgentTaskSnapshot["writeAccess"],
) {
  // 恢复期间草稿与附件仍是本地编辑，保留当前焦点和 IME 上下文。
  const draftInputDisabled = state === "submitting" || writeAccess === "external";
  return {
    attachmentsDisabled: draftInputDisabled,
    draftInputDisabled,
    turnControlsDisabled: draftInputDisabled || state === "reconnecting",
  };
}
