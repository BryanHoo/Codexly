export const common = {
  assistantDirectives: {
    followup: "填入输入框",
    "git-stage": "暂存记录",
    "git-commit": "提交记录",
    "git-create-branch": "分支记录",
    "git-push": "推送记录",
    "git-create-pr": "PR 记录",
    "git-create-pr-draft": "草稿 PR 记录",
  },

  imagePreview: {
    actualSize: "原始尺寸",
    fit: "适应容器",
    loadError: "图片无法预览",
    loading: "正在加载图片",
    zoomIn: "放大图片",
    zoomOut: "缩小图片",
  },
  access: {
    checking: "正在验证访问权限",
    codeLabel: "访问密码",
    loadError: "无法验证访问权限",
    pair: "配对",
    pairing: "正在配对",
    pairingDescription: "输入 CodeAgent 启动时设置或显示的访问密码。",
    pairingError: "无法完成配对，请检查访问密码后重试",
    pairingTitle: "连接可信局域网会话",
  },
  actions: {
    close: "关闭通知",
    backToWorkbench: "返回工作台",
    retry: "重试",
  },
  app: {
    actionFailed: "操作失败",
    actionSucceeded: "操作成功",
    loadingProjects: "正在加载项目",
    noProjects: "尚未添加项目",
    notificationRegion: "通知",
  },
  errors: {
    taskDeletionBlockedByForks:
      "无法删除此任务：分叉任务仍在使用它的历史记录。你可以归档此任务，或先删除相关分叉任务后再试。",
    notFoundDescription: "当前地址不属于已注册的应用路由。",
    notFoundTitle: "页面不存在",
    routeErrorLabel: "路由错误",
    routeErrorTitle: "页面加载失败",
    workbenchLoad: {
      startup: {
        title: "工作台加载失败",
        description: "请确认 CodeAgent 服务正在运行，然后重试。",
      },
      tasks: {
        title: "项目任务列表加载失败",
        description: "请重试以重新获取当前项目的任务列表。",
      },
      skills: {
        title: "技能列表加载失败",
        description: "请重试以重新获取可用技能。",
      },
      settings: {
        title: "工作台配置加载失败",
        description: "请重试以重新读取工作台配置。",
      },
    },
  },
  language: {
    english: "English",
    simplifiedChinese: "简体中文",
  },
} as const;
