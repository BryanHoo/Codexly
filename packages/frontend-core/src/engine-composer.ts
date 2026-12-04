import type {
  AgentEngine,
  AgentModel,
  ClaudePermissionMode,
  AgentTaskSettings,
  AgentTaskSnapshot,
  ClaudeSettings,
} from "@codexly/protocol";

export function deriveComposerInputAvailability(
  state: "failed" | "idle" | "reconnecting" | "running" | "submitting",
  writeAccess?: AgentTaskSnapshot["writeAccess"],
) {
  // 恢复期间草稿与附件仍是本地编辑，保留当前焦点和 IME 上下文。
  const draftInputDisabled =
    state === "submitting" || writeAccess === "external" || writeAccess === "unavailable";
  return {
    attachmentsDisabled: draftInputDisabled,
    draftInputDisabled,
    turnControlsDisabled:
      draftInputDisabled || writeAccess === "checking" || state === "reconnecting",
  };
}

export function resolveComposerEngine(
  taskId: string | undefined,
  task: Readonly<{ engine?: AgentEngine }> | undefined,
  draftEngine: AgentEngine,
  configured?: Readonly<Record<AgentEngine, boolean>>,
  preserveDraftEngine = false,
): AgentEngine {
  // 历史任务缺少字段表示旧版 Codex；不能让当前草稿选择污染历史归属。
  if (taskId !== undefined) return task?.engine ?? "codex";
  // 已保存的计划只恢复自己的引擎；配置暂不可用也不能静默改写执行目标。
  if (preserveDraftEngine) return draftEngine;
  // 单引擎配置优先于草稿记忆，避免卸载配置后仍将新消息发往失效的引擎。
  if (configured !== undefined && !(configured.codex && configured.claude)) {
    return configured.claude ? "claude" : "codex";
  }
  return draftEngine;
}

export function resolveClaudeComposerSettings(
  settings: AgentTaskSettings,
  models: readonly AgentModel[],
  defaults?: ClaudeSettings,
): AgentTaskSettings {
  if (settings.engineOptions?.engine === "claude") return settings;
  const model = models.find((model) => model.isDefault) ?? models[0];
  return {
    model:
      defaults?.model && defaults.model !== "default" ? defaults.model : (model?.id ?? "default"),
    reasoningEffort: defaults?.reasoningEffort ?? "",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxMode: "workspace-write",
    engineOptions: { engine: "claude", permissionMode: defaults?.permissionMode ?? "default" },
  };
}

/** 切回 Codex 时使用其模型目录，不能携带 Claude 的模型和权限封套。 */
export function resolveCodexComposerSettings(
  settings: AgentTaskSettings,
  models: readonly AgentModel[],
): AgentTaskSettings {
  if (settings.engineOptions === undefined) return settings;
  const model = models.find((item) => item.isDefault) ?? models[0];
  return {
    model: model?.id ?? "",
    reasoningEffort: model?.defaultReasoningEffort ?? "",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxMode: "workspace-write",
  };
}

/** 两端统一以已确认的原生权限覆盖本地选择，防止旧 override 遮蔽自主计划模式切换。 */
export function resolveActualClaudePermission(
  settings: AgentTaskSettings,
  configuration: Readonly<{ permissionMode?: ClaudePermissionMode }> | undefined,
): AgentTaskSettings {
  const mode = configuration?.permissionMode;
  if (
    settings.engineOptions?.engine !== "claude" ||
    mode === undefined ||
    settings.engineOptions.permissionMode === mode
  )
    return settings;
  return { ...settings, engineOptions: { engine: "claude", permissionMode: mode } };
}
