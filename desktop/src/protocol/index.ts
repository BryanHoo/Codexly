// 任务、项目、设置和事件只有一套传输结构。此处只补充系统窗口和安装包的原生类型。
export * from "@codexly/protocol";
export * from "./project-terminal.js";
export * from "./diagnostics.js";
export {
  NativeAppInfoResponseSchema as AppInfoResponseSchema,
  NativeAppUpdateStatusSchema as AppUpdateStatusSchema,
  type NativeAppInfoResponse as AppInfoResponse,
  type AppUpdateInstallProgress,
  type AutomaticUpdate,
  type NativeAppUpdateStatus as AppUpdateStatus,
} from "@codexly/protocol";
