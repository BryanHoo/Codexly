import { composerGitChinese, composerGitEnglish } from "./composer-git-labels.js";

/** Composer 共用文案集中维护，避免两端标签和工具栏入口名称发生偏差。 */
export const composerLabelsChinese = {
  overwriteDraft: "编辑这条排队消息将覆盖当前输入框中的内容和附件。是否继续？",
  confirmOverwrite: "是",
  resumeQueuedEdit: "继续编辑",
  editingQueued: "编辑中",
  editQueuedTooltip: "编辑排队消息",
  pastingAttachments: "正在粘贴附件…",
  cancelAttachmentPaste: "取消粘贴附件",
  pasteAttachmentsFailed: "有 {{count}} 个附件未能粘贴，请检查草稿并重新添加。",
  modelImageInputUnsupported: "所选模型不支持图片输入",
  goalObjectiveRequired: "目标模式需要输入目标文本",
  goalObjectiveTooLong: "目标文本不能超过 4,000 个字符",
  goalStructuredInputUnsupported: "目标模式暂不支持附件或 Skill，请改用文本和 @文件路径",
  connectingLive: "正在建立实时连接",
  reconnectingLive: "正在恢复实时连接",
  liveDisconnected: "实时连接已断开",
  loading: "正在加载输入框",
  ...composerGitChinese,
  moreSettings: "更多配置",
  settingsTitle: "输入配置",
  fastMode: "快速模式",
} as const;

export const composerLabelsEnglish = {
  overwriteDraft:
    "Editing this queued message will replace the current text and attachments. Continue?",
  confirmOverwrite: "Yes",
  resumeQueuedEdit: "Resume editing",
  editingQueued: "Editing",
  editQueuedTooltip: "Edit queued message",
  pastingAttachments: "Pasting attachments…",
  cancelAttachmentPaste: "Cancel attachment paste",
  pasteAttachmentsFailed:
    "Attachments skipped: {{count}}. Check your draft and add missing items again.",
  modelImageInputUnsupported: "The selected model does not support image input",
  goalObjectiveRequired: "Goal mode requires an objective",
  goalObjectiveTooLong: "The goal objective cannot exceed 4,000 characters",
  goalStructuredInputUnsupported:
    "Goal mode does not support attachments or Skills; use text and @file paths instead",
  connectingLive: "Connecting to live updates",
  reconnectingLive: "Restoring live connection",
  liveDisconnected: "Live connection closed",
  loading: "Loading message input",
  ...composerGitEnglish,
  moreSettings: "More settings",
  settingsTitle: "Message settings",
  fastMode: "Fast mode",
} as const;
