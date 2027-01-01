import { afterEach, describe, expect, it } from "vitest";

import { i18n } from "@codexly/workbench/i18n";
import { NativeCommandError } from "../../platform/tauri/native-invoke.js";
import { actionErrorMessage } from "@codexly/workbench/action-notifications";

describe("actionErrorMessage", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("explains why fork history blocks deletion without changing diagnostic details", () => {
    const message =
      "cannot delete thread 01a03139-f883-73c1-abad-402de0de6252: forked history still references it";
    const error = new NativeCommandError("CODEX_RPC_ERROR", message, -32600);

    expect(actionErrorMessage(error)).toBe(
      "无法删除此任务：分叉任务仍在使用它的历史记录。你可以归档此任务，或先删除相关分叉任务后再试。",
    );
    expect(error.message).toBe(message);
  });

  it("uses the selected language for fork history deletion guidance", async () => {
    await i18n.changeLanguage("en");

    expect(
      actionErrorMessage("cannot delete thread task-1: forked history still references it"),
    ).toBe(
      "This task can’t be deleted because forked tasks still use its history. You can archive it, or delete the related forked tasks first and try again.",
    );
  });

  it("localizes attachment size errors with the file and image limits", async () => {
    const error = new NativeCommandError("ATTACHMENT_TOO_LARGE", "backend fallback");

    expect(actionErrorMessage(error)).toBe(
      "附件超过大小限制：普通文件最多 512 MiB，图片最多 50 MiB。",
    );
    await i18n.changeLanguage("en");
    expect(actionErrorMessage(error)).toBe(
      "The attachment is too large. Files support up to 512 MiB and images up to 50 MiB.",
    );
  });

  it.each([
    ["FILE_OPEN_TARGET_UNAVAILABLE", "读取权限", "permissions"],
    ["FILE_OPEN_APPLICATION_FAILED", "应用未能", "could not open"],
    ["GIT_NOT_FOUND","安装 Git","install Git"],
    ["GIT_LOCAL_CHANGES_OVERWRITTEN", "git stash", "stash"],
    ["GIT_STATUS_TOO_LARGE", ".gitignore", "ignore generated files"],
    ["GIT_COMMAND_FAILED", "git status", "git status"],
    ["GIT_OUTPUT_INVALID", "git status", "git status"],
    ["GIT_OUTPUT_TOO_LARGE", ".gitignore", "ignore generated files"],
    ["GIT_PATH_ENCODING_UNSUPPORTED", "UTF-8", "UTF-8"],
    ["GIT_REPOSITORY_UNAVAILABLE", "Git 仓库", "repository"],
    ["SNAPSHOT_MISMATCH", "刷新 Git", "Refresh Git"],
    ["INVALID_BRANCH", "分支名称", "branch name"],
  ] as const)("localizes %s without replacing diagnostic details", async (code, zh, en) => {
    const error = new NativeCommandError(code, "original diagnostic");
    expect(actionErrorMessage(error)).toContain(zh);
    await i18n.changeLanguage("en");
    expect(actionErrorMessage(error)).toContain(en);
    expect(error.message).toBe("original diagnostic");
  });

  it("explains Codex startup errors from the desktop host in both languages", async () => {
    const error = new NativeCommandError("ACP_REQUEST_FAILED", "CODEX_HOME_MISSING");
    expect(actionErrorMessage(error)).toContain(".codex");
    await i18n.changeLanguage("en");
    expect(actionErrorMessage(error)).toContain("sign in");
    expect(error.message).toBe("CODEX_HOME_MISSING");
  });

  it("shows the Codex RPC error message", () => {
    const error = new NativeCommandError(
      "CODEX_RPC_ERROR",
      "invalid value: expected TOML value",
      -32600,
    );

    expect(actionErrorMessage(error)).toBe("invalid value: expected TOML value");
  });
});
