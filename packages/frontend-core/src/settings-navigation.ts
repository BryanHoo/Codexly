/** 设置归属由两端共用；平台只过滤自身不支持的入口，不挂载面板来建立搜索索引。 */
export const settingsSectionGroups = [
  { id: "personal", sections: ["appearance", "prompts", "pets", "git"] },
  { id: "agents", sections: ["acp", "global-instructions"] },
  { id: "app", sections: ["servers", "access", "about"] },
] as const;
/** 旧入口仅用于兼容已有跳转，实际导航统一落到 ACP。 */
export type SettingsSectionId =
  | (typeof settingsSectionGroups)[number]["sections"][number]
  | "provider"
  | "agent"
  | "personalization";

export function resolveSettingsSection(section: SettingsSectionId): SettingsSectionId {
  return settingsSectionEngine(section) ? "acp" : section;
}

export const settingsSectionSearchKeys: Record<SettingsSectionId, readonly string[]> = {
  acp: [
    "sectionKeywords.acp",
    "fields.fastMode",
    "fields.model",
    "fields.reasoningEffort",
    "fields.approvalPolicy",
    "fields.sandbox",
    "agent.webSearch.label",
    "agent.modelVerbosity.label",
  ],
  "global-instructions": [],
  access: [],
  servers: [],
  prompts: ["sections.prompts", "sectionKeywords.prompts"],
  git: [
    "fields.defaultAgent",
    "fields.defaultModel",
    "fields.commitMessagePrompt",
    "fields.taskTitlePrompt",
  ],
  personalization: [
    "personalization.instructions",
    "personalization.memories",
    "personalization.enabled",
    "personalization.external",
  ],
  appearance: [
    "fields.productName",
    "fields.productLogo",
    "appearance.colorMode",
    "appearance.language",
    "appearance.notifications",
    "fields.defaultOpenWith",
    "fields.followUpMessages",
    "general.editor",
    "general.inspectorInitiallyOpen",
    "general.taskNotifications",
    "background.label",
    "background.bing",
    "background.custom",
    "background.blurLabel",
    "background.overlayOpacityLabel",
  ],
  pets: ["pets.enabled", "pets.selectionLabel"],
  provider: [
    "provider.apiKey",
    "provider.baseUrl",
    "provider.models",
    "provider.official",
    "provider.custom",
  ],
  agent: [
    "fields.fastMode",
    "fields.model",
    "fields.reasoningEffort",
    "fields.approvalPolicy",
    "fields.sandbox",
    "agent.webSearch.label",
    "agent.modelVerbosity.label",
  ],
  about: ["about.update", "about.releaseNotes"],
};

/** 一个引擎的连接、模型和个性化设置共用启用边界，不能从其他子菜单绕过准备。 */
export function settingsSectionEngine(section: SettingsSectionId): "codex" | undefined {
  if (section === "provider" || section === "agent" || section === "personalization")
    return "codex";
  return undefined;
}
