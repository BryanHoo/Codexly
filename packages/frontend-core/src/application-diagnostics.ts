/** 两端共用异常和告警投影，记录器只保留当前运行环境允许的字段。 */
export type FrontendDiagnostic = Readonly<{
  context: Record<string, boolean | number | string | null>;
  errorMessage: string | null;
  event: string;
  level: "error" | "warn";
  stack: string | null;
}>;
export type DiagnosticRecorder = (input: FrontendDiagnostic) => void;

let installedRecorder: DiagnosticRecorder | undefined;

export function createReactDiagnosticHandlers(record: DiagnosticRecorder) {
  return {
    onCaughtError(error: unknown, info: { componentStack?: string | null | undefined }) {
      recordApplicationError(record, "react_error_caught", error, info.componentStack);
    },
    onRecoverableError(error: unknown, info: { componentStack?: string | null | undefined }) {
      recordApplicationError(record, "react_error_recoverable", error, info.componentStack);
    },
    onUncaughtError(error: unknown, info: { componentStack?: string | null | undefined }) {
      recordApplicationError(record, "react_error_uncaught", error, info.componentStack);
    },
  };
}

export function installGlobalDiagnostics(target: Window, record: DiagnosticRecorder): () => void {
  const onError = (event: ErrorEvent) => {
    recordApplicationError(record, "window_error", event.error ?? event.message);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    recordApplicationError(record, "unhandled_promise_rejection", event.reason);
  };
  installedRecorder = record;
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    if (installedRecorder === record) installedRecorder = undefined;
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}

export function recordApplicationError(
  record: DiagnosticRecorder,
  event: string,
  error: unknown,
  componentStack?: string | null,
): void {
  report(record, event, "error", error, {}, componentStack);
}

type InternalDiagnosticValue = FrontendDiagnostic["context"][string] | undefined;
export type InternalDiagnosticContext = Readonly<Record<string, InternalDiagnosticValue>>;

export function recordInternalWarning(
  event: string,
  error: unknown,
  context: InternalDiagnosticContext = {},
): void {
  report(installedRecorder, event, "warn", error, context);
}

function report(
  record: DiagnosticRecorder | undefined,
  event: string,
  level: FrontendDiagnostic["level"],
  error: unknown,
  context: InternalDiagnosticContext,
  componentStack?: string | null,
): void {
  // 诊断失败不可触发新的未处理异常。后台告警也不能弹出用户操作提示。
  try {
    const message =
      error instanceof Error
        ? error.message || error.name
        : typeof error === "string" && error.trim()
          ? error
          : level === "error"
            ? "Unknown application error"
            : "Unknown internal error";
    if (!record) {
      // 独立 SDK 尚未安装应用记录器。控制台不能保留工作区、任务身份或未过滤的错误。
      console.warn("Codexly internal warning", {
        diagnosticCode: event,
        errorMessage: sanitizeText(message, 512),
      });
      return;
    }
    record({
      context: Object.fromEntries(
        Object.entries(context).filter(
          (entry): entry is [string, Exclude<InternalDiagnosticValue, undefined>] =>
            entry[1] !== undefined,
        ),
      ),
      errorMessage: message,
      event,
      level,
      stack: componentStack ?? (error instanceof Error ? (error.stack ?? null) : null),
    });
  } catch {
    // 原始异常或录制器异常都不阻断主流程。
  }
}

function sanitizeText(value: string, limit: number): string {
  const bounded = value.slice(0, 8_192);
  if (
    /authorization|bearer\s|api[_-]?key|access[_-]?token|password|secret|cookie|sk-[\w-]+/iu.test(
      bounded,
    )
  )
    return "[redacted sensitive text]";
  // 仅保留脚本文件名与行列定位，删除来源地址、查询参数和宿主路径。
  return bounded
    .replace(/(?:https?:\/\/|file:\/\/\/|[A-Z]:\\|\/)[^\s)]+/giu, (path) => {
      const clean = path.split(/[?#]/u)[0] ?? "";
      return /(?:^|[/\\])([\w.-]+\.[cm]?[jt]sx?(?::\d+){0,2})$/u.exec(clean)?.[1] ?? "[path]";
    })
    .slice(0, limit);
}

// 在进入内存缓存或原生 IPC 前统一限制长度并移除凭据、路径和 URL 查询参数。
export function diagnosticDetails(input: FrontendDiagnostic) {
  return {
    event: /^[a-z0-9_.-]{1,64}$/u.test(input.event) ? input.event : "invalid_frontend_event",
    level: input.level,
    errorMessage: sanitizeText(input.errorMessage ?? "Unknown application error", 512),
    stack: input.stack === null ? null : sanitizeText(input.stack, 2_048),
  };
}
