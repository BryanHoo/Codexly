// 桌面启动阶段的 IPC 需要这些错误定义，独立模块可避免首屏加载任务 Schema。
export const ACP_PROJECT_CAPACITY = "ACP_PROJECT_CAPACITY";
export const ACP_PROJECT_CAPACITY_MESSAGE =
  "ACP 项目运行时已达上限。请稍后重试。如果持续出现，请等待正在执行的任务结束后重启 CodeAgent。";

export class AcpProjectCapacityError extends Error {
  readonly code = ACP_PROJECT_CAPACITY;

  constructor() {
    super(ACP_PROJECT_CAPACITY_MESSAGE);
    this.name = "AcpProjectCapacityError";
  }
}
