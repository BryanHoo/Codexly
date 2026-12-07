export const common = {
  assistantDirectives: {
    "followup": "填入输入框",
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
    attachmentTooLarge: "附件超过大小限制：普通文件最多 50 MiB，图片最多 512 MiB。",
    gitPathEncodingUnsupported: "Git 文件名非 UTF-8，请重命名后重试。",
    gitRepositoryUnavailable: "Git 仓库不可用，请重选仓库根目录。",
    gitCommandFailed: "Git 操作失败，请检查仓库状态后重试。详情见诊断日志。",
    gitInvalidBranch: "分支名称无效，请修改后重试。",
    gitLocalChangesOverwritten: "切换分支会覆盖本地修改，请先提交或运行 git stash 后重试。",
    gitNotFound: "未检测到 Git，请安装 Git 并重启 CodeAgent。",
    gitSnapshotChanged: "文件已变更，请刷新 Git 状态后重试。",
    gitStatusTooLarge: "Git 数据量过大，请缩小读取范围或将生成文件加入 .gitignore。",
    fileOpenTargetUnavailable: "文件不存在或无法访问，请确认文件是否已移动、删除，或检查访问权限。",
    fileOpenApplicationFailed: "系统默认应用未能打开文件，请在 Finder 或文件管理器中检查默认打开方式。",
    notFoundDescription: "当前地址不属于已注册的应用路由。",
    notFoundTitle: "页面不存在",
    routeErrorLabel: "路由错误",
    routeErrorTitle: "页面加载失败",
    workbenchLoad: {
      startup: {
        title: "工作台加载失败",
        description: "请重试。如果问题持续，请重启 CodeAgent。",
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
