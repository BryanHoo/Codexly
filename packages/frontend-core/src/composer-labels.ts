import { composerGitChinese, composerGitEnglish } from "./composer-git-labels.js";

/** Composer 共用文案集中维护，避免两端标签和工具栏入口名称发生偏差。 */
export const composerLabelsChinese = {
  modelAudioInputUnsupported: "所选模型不支持音频输入",
  modelImageInputUnsupported: "所选模型不支持图片输入",
  goalObjectiveRequired: "目标模式需要输入目标文本",
  goalObjectiveTooLong: "目标文本不能超过 4,000 个字符",
  goalStructuredInputUnsupported: "目标模式暂不支持附件或 Skill，请改用文本和 @文件路径",
  loading: "正在加载输入框",
  ...composerGitChinese,
  moreSettings: "更多配置",
  settingsTitle: "输入配置",
  fastMode: "快速模式",
} as const;

export const composerLabelsEnglish = {
  modelAudioInputUnsupported: "The selected model does not support audio input",
  modelImageInputUnsupported: "The selected model does not support image input",
  goalObjectiveRequired: "Goal mode requires an objective",
  goalObjectiveTooLong: "The goal objective cannot exceed 4,000 characters",
  goalStructuredInputUnsupported:
    "Goal mode does not support attachments or Skills; use text and @file paths instead",
  loading: "Loading message input",
  ...composerGitEnglish,
  moreSettings: "More settings",
  settingsTitle: "Message settings",
  fastMode: "Fast mode",
} as const;
