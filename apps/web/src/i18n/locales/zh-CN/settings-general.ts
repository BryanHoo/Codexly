export const generalSettings = {
  inspectorInitiallyOpen: "默认展开右栏",
  inspectorInitiallyOpenDescription: "进入会话或项目工作区时自动展开右栏。",
  independentFileDiffs: "独立显示文件差异",
  independentFileDiffsDescription:
    "在流式回复中展开显示每个文件的具体修改，独立于工具和命令折叠；回合完成后收入执行过程。",
  stickyPrompt: "消息吸顶",
  stickyPromptDescription: "滚动阅读时，在顶部显示当前用户消息的摘要，点击可回看原文。",
  messageNavigation: "消息目录锚点",
  messageNavigationDescription: "在消息右侧显示目录锚点，点击可快速跳转到对应消息。",
  permissions: "权限",
  preferences: "通用",
  editor: "编辑器",
  approvalDescription: "选择任务请求额外权限时的审批方式。",
  sandboxDescription: "限制任务对文件的访问范围；完全访问允许操作工作区之外的文件。",
  openAppDescription: "打开项目文件和文件夹时优先使用的应用。",
  languageDescription: "CodeAgent 的界面语言。",
  themeDescription: "选择浅色、深色或跟随系统外观。",
  followUpDescription: "任务运行时，将新消息加入队列，或立即引导当前任务。",
  taskNotifications: "任务通知",
  notificationsDescription: "任务完成、失败或需要处理时发送系统通知。",
} as const;

export const agentSettings = {
  contextWindow: {
    label: "上下文窗口",
    description: "填写 272–1000，留空自动。",
    automatic: "自动",
    invalid: "请输入 272–1000 的整数，或留空。",
  },

  storage: {
    title: "历史文件存储",
    description: "由 Codex 在后台压缩服务端超过 7 天未写入的历史文件，释放服务端磁盘空间。",
    compatibility: "共用此历史目录的其他 Codex 客户端也需支持压缩历史文件。",
    action: "压缩历史文件",
    pending: "正在提交…",
    scheduled: "已提交后台压缩请求；不表示压缩已完成，也可能没有符合条件的文件。",
    failed: "压缩请求提交失败，请检查 Codex 连接后重试。",
  },

  defaults: "智能体默认设置",
  model: "模型默认设置",
  webSearch: {
    label: "网页搜索",
    description: "选择新任务搜索网页的方式。",
    disabled: "关闭",
    cached: "缓存",
    live: "实时",
  },
  modelVerbosity: {
    label: "输出详细程度",
    description: "选择新任务回复包含细节的详细程度，支持情况因模型而异。",
    default: "模型默认",
    low: "简洁",
    medium: "适中",
    high: "详细",
  },
} as const;
