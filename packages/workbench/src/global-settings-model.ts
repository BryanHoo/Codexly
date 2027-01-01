import {
  DEFAULT_GENERATION_MODEL,
  type AgentGlobalSettings,
  type AgentModel,
  type AgentProjectDefaults,
} from "@codexly/protocol";

import { readThemePreference, type ThemePreference } from "@codexly/frontend-core/theme-preference";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
export function resolveGlobalSettingsModel(
  models: readonly AgentModel[],
  modelId: string,
  requestedEffort: string,
): Pick<AgentProjectDefaults, "model" | "reasoningEffort"> {
  const model = models.find((item) => item.id === modelId);
  if (model === undefined) {
    return { model: modelId, reasoningEffort: requestedEffort };
  }
  const reasoningEffort = model.supportedReasoningEfforts.some(
    (effort) => effort.id === requestedEffort,
  )
    ? requestedEffort
    : model.defaultReasoningEffort;
  return { model: model.id, reasoningEffort };
}

export function createFallbackSettings(models: readonly AgentModel[]): AgentGlobalSettings {
  const model = models.find((item) => item.isDefault) ?? models[0];
  return {
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    defaultAgent: "codex",
    defaultModel: DEFAULT_GENERATION_MODEL,
    commitMessagePrompt: "",
    defaultOpenAppId: null,
    fastMode: false,
    modelContextWindow: null,
    followUpBehavior: "queue",
    model: model?.id ?? "",
    pet: { enabled: false, selectedPetId: null },
    reasoningEffort: model?.defaultReasoningEffort ?? "",
    sandboxMode: "workspace-write",
  };
}

export function readInitialTheme(): ThemePreference {
  return readThemePreference(getDevicePreferenceStorage());
}
