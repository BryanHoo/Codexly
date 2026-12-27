import { describe, expect, it } from "vitest";

import {
  displayError,
  errorGuidance,
  mutationResult,
  notificationGuidance,
} from "./action-feedback.js";

describe("操作结果提示", () => {
  it("区分任务和定时任务的开关方向，内部排序和嵌套操作不提示成功", () => {
    expect(mutationResult(["tasks", "pin"], { pinned: true })).toBe("taskPinned");
    expect(mutationResult(["tasks", "pin"], { pinned: false })).toBe("taskUnpinned");
    expect(mutationResult(["scheduled-tasks", "enabled"], { enabled: true })).toBe(
      "scheduleEnabled",
    );
    expect(mutationResult(["scheduled-tasks", "enabled"], { enabled: false })).toBe(
      "scheduleDisabled",
    );
    expect(mutationResult(["projects", "remove"], "project-id")).toBe("projectRemoved");
    expect(mutationResult(["projects", "remove", "file"], null)).toBeUndefined();
    expect(mutationResult(["tasks", "reorder"], null)).toBeUndefined();
    expect(mutationResult(undefined, null)).toBeUndefined();
  });

  it("提交状态不确定时保留防重复提交指引，通用失败消息不能覆盖业务错误码", () => {
    const error = Object.assign(new Error("Request is invalid"), {
      code: "SUBMISSION_OUTCOME_UNKNOWN",
    });
    expect(notificationGuidance(error, "zh-CN")).toBeUndefined();
    expect(displayError(error)).toContain("避免重复发送");
    expect(displayError(error, "en-US")).toContain("avoid duplicates");
    expect(displayError("ACP_HOST_PROMPT_NOT_SUBMITTED")).toContain("重新发送");
  });

  it.each([
    ["PROJECT_PATH_OUTSIDE_WORKSPACE", "复制到当前项目", "copy the file"],
    ["PROJECT_PATH_PROTECTED", "Git 面板", "Git panel"],
    ["PROJECT_PATH_SYMLINK", "原文件", "original file"],
    ["PROJECT_FILE_PERMISSION_DENIED", "权限", "permissions"],
    ["FILE_OPEN_APPLICATION_UNAVAILABLE", "已安装", "installed"],
    ["NO_UPSTREAM", "上游分支", "remote tracking branch"],
  ])("通知按 %s 给出对应语言的恢复建议，不影响行内错误", (code, zh, en) => {
    const error = Object.assign(new Error("Request is invalid"), { code });
    expect(notificationGuidance(error, "zh-CN")).toContain(zh);
    expect(notificationGuidance(error, "en")).toContain(en);
    expect(errorGuidance(code)).toBeUndefined();
  });

  it("兼容桌面固定错误文本和 Web 错误名，未知错误保留可读内容", () => {
    expect(notificationGuidance(" ACP host unavailable ", "en")).toEqual(
      errorGuidance("ACP host disconnected", "en"),
    );
    expect(displayError(Object.assign(new Error(""), { name: "TimeoutError" }))).toContain("超时");
    expect(displayError(new Error("  disk full  "))).toBe("disk full");
    expect(displayError(null, "en-GB")).toContain("Refresh");
  });
});
