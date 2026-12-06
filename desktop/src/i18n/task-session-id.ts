import { i18n } from "./i18n.js";

// 复制文案随工作台加载，避免占用桌面首屏预算。
i18n.addResourceBundle("zh-CN", "workbench", {
  sidebar: {
    copyTaskSessionId: "复制 Agent 会话 ID",
    taskSessionIdUnavailable: "该任务尚未建立 Agent 会话。",
    copyTaskSessionIdFailed: "无法复制 Agent 会话 ID，请重试。",
  },
  taskBoard: { copyTaskSessionId: "复制任务 {{id}} 的 Agent 会话 ID" },
}, true);
i18n.addResourceBundle("en", "workbench", {
  sidebar: {
    copyTaskSessionId: "Copy Agent session ID",
    taskSessionIdUnavailable: "This task does not have an Agent session yet.",
    copyTaskSessionIdFailed: "Could not copy the Agent session ID. Try again.",
  },
  taskBoard: { copyTaskSessionId: "Copy Agent session ID for task {{id}}" },
}, true);
