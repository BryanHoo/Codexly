import { expect, it, vi } from "vitest";
import {
  recordInternalWarning,
  createReactDiagnosticHandlers,
  installGlobalDiagnostics,
} from "./application-diagnostics.js";

it("records React error details and removes global listeners on cleanup", () => {
  const record = vi.fn();
  const target = new EventTarget() as Window;
  const cleanup = installGlobalDiagnostics(target, record);
  createReactDiagnosticHandlers(record).onUncaughtError(new Error("render failed"), {
    componentStack: "at Workbench",
  });
  expect(record).toHaveBeenLastCalledWith(
    expect.objectContaining({
      event: "react_error_uncaught",
      errorMessage: "render failed",
      stack: "at Workbench",
      context: {},
    }),
  );
  target.dispatchEvent(Object.assign(new Event("error"), { error: new Error("window failed") }));
  target.dispatchEvent(
    Object.assign(new Event("unhandledrejection"), { reason: "promise failed" }),
  );
  expect(record).toHaveBeenCalledTimes(3);
  cleanup();
  target.dispatchEvent(Object.assign(new Event("error"), { message: "ignored" }));
  expect(record).toHaveBeenCalledTimes(3);
});

it("后台告警使用同一记录器，忽略空字段，记录失败不干扰事件处理", () => {
  const record = vi.fn();
  const cleanup = installGlobalDiagnostics(new EventTarget() as Window, record);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const failure = new Error("socket closed");
    recordInternalWarning("event_connection_failed", failure, {
      projectId: "p",
      taskId: undefined,
    });
    expect(record).toHaveBeenCalledWith({
      event: "event_connection_failed",
      level: "warn",
      context: { projectId: "p" },
      errorMessage: "socket closed",
      stack: failure.stack,
    });
    record.mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    recordInternalWarning("retry_failed", { private: "hidden" });
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ errorMessage: "Unknown internal error" }),
    );
    expect(warn).not.toHaveBeenCalled();
  } finally {
    cleanup();
    warn.mockRestore();
  }
});

it("保留 React 的可恢复字符串错误和空的组件堆栈", () => {
  const record = vi.fn();
  createReactDiagnosticHandlers(record).onRecoverableError("hydration failed", {
    componentStack: "",
  });
  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({
      errorMessage: "hydration failed",
      event: "react_error_recoverable",
      stack: "",
    }),
  );
});
