import { QueryClient } from "@tanstack/react-query";
import { CodexlyClient } from "@codexly/client";
import type { MutationCache } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock("@codexly/ui/core/notifications", () => ({ toast }));

import {
  ACTION_NOTIFICATION_META_KEY,
  actionErrorMessage,
  createActionMutationCache,
  notifyActionError,
  notifyActionSuccess,
} from "@codexly/workbench/action-notifications";
import { i18n } from "@codexly/workbench/i18n";

async function executeMutation(
  mutationCache: MutationCache,
  mutationFn: () => Promise<unknown>,
  meta?: Record<string, unknown>,
): Promise<void> {
  const client = new QueryClient({ mutationCache });
  await client
    .getMutationCache()
    .build(client, { ...(meta === undefined ? {} : { meta }), mutationFn, retry: false })
    .execute(undefined);
}

describe("action notifications", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  beforeEach(() => {
    toast.error.mockReset();
    toast.success.mockReset();
  });

  it("explains missing Codex settings without leaking the underlying path", () => {
    const failure = Object.assign(new Error("CODEX_HOME_MISSING"), { code: "PROVIDER_ERROR" });
    expect(actionErrorMessage(failure)).toContain(".codex");
    expect(actionErrorMessage(failure)).toContain("登录");
  });

  it("上传失败保留真实的附件大小限制并隐藏响应原文", async () => {
    const failure = {
      code: "INVALID_REQUEST",
      message: "Attachment is too large",
      retryable: false,
    };
    const client = new CodexlyClient({
      fetch: () => Promise.resolve(Response.json(failure, { status: 413 })),
    });
    await expect(
      executeMutation(createActionMutationCache(), () =>
        client.uploadAttachment("project", {
          content: new Blob(["abc"]),
          kind: "file",
          name: "notes.txt",
        }),
      ),
    ).rejects.toMatchObject({ ...failure, status: 413 });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("512 MiB"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("50 MiB"));
  });
  it.each([
    ["PROJECT_PATH_OUTSIDE_WORKSPACE", "当前连接无权访问", "outside"],
    ["PROJECT_PATH_SYMLINK", "符号链接", "symbolic link"],
    ["PROJECT_PATH_PROTECTED", ".git", ".git"],
    ["PROJECT_FILE_PERMISSION_DENIED", "系统拒绝", "permission"],
    ["PROJECT_FILE_NOT_FOUND", "移动或改名", "renamed"],
    ["FILE_OPEN_APPLICATION_UNAVAILABLE", "未找到", "not available"],
    ["FILE_OPEN_APPLICATION_FAILED", "应用未能", "could not open"],
    ["PROJECT_ROOT_INVALID", "项目目录", "project folder"],
    ["GIT_NOT_FOUND", "安装 Git", "install Git"],
  ])("把 %s 的原因从 HTTP 响应传到操作提示", async (code, zh, en) => {
    const client = new CodexlyClient({
      fetch: () =>
        Promise.resolve(
          Response.json({ code, message: "Request is invalid", retryable: false }, { status: 400 }),
        ),
    });
    await expect(
      executeMutation(createActionMutationCache(), () =>
        client.openProject("project", "/workspace", { appId: "finder", path: "dist.zip" }),
      ),
    ).rejects.toMatchObject({ code });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(zh));
    await i18n.changeLanguage("en");
    notifyActionError(Object.assign(new Error(), { code }));
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining(en));
  });

  it("only announces success with a specific result and still reports errors", async () => {
    const mutationCache = createActionMutationCache();

    await executeMutation(mutationCache, () => Promise.resolve({ status: "ok" }));
    await expect(
      executeMutation(mutationCache, () => Promise.reject(new Error("native RPC details"))),
    ).rejects.toThrow("native RPC details");

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("native RPC details");
  });

  it("explains a running task blocking project removal on Web and desktop", async () => {
    const client = new CodexlyClient({
      fetch: () =>
        Promise.resolve(
          Response.json(
            { code: "TASK_RUNNING", message: "Task is running", retryable: false },
            { status: 409 },
          ),
        ),
    });
    await expect(
      executeMutation(createActionMutationCache(), () => client.removeProject("project")),
    ).rejects.toMatchObject({ code: "TASK_RUNNING", status: 409 });
    const guidance = "仍有任务在运行。请先停止任务或等待任务结束，再重试。";
    expect(toast.error).toHaveBeenCalledWith(guidance);
    expect(actionErrorMessage("stop the running task before removing it")).toBe(guidance);
  });

  it("explains why fork history blocks deletion without changing the original error", async () => {
    const message =
      "cannot delete thread 01a03139-f883-73c1-abad-402de0de6252: forked history still references it";
    const error = new Error(message);

    await expect(
      executeMutation(createActionMutationCache(), () => Promise.reject(error)),
    ).rejects.toBe(error);

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "无法删除此任务：分叉任务仍在使用它的历史记录。你可以归档此任务，或先删除相关分叉任务后再试。",
    );
    expect(toast.success).not.toHaveBeenCalled();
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

  it("supports action-specific success text and explicit silent mutations", async () => {
    const mutationCache = createActionMutationCache();

    await executeMutation(mutationCache, () => Promise.resolve(undefined), {
      [ACTION_NOTIFICATION_META_KEY]: { successMessage: "设置已保存" },
    });
    await executeMutation(mutationCache, () => Promise.resolve(undefined), {
      [ACTION_NOTIFICATION_META_KEY]: false,
    });

    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("设置已保存");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("announces the actual result of task changes, but respects silent mutations", async () => {
    const client = new QueryClient({ mutationCache: createActionMutationCache() });
    const pin = (pinned: boolean, silent = false) =>
      client
        .getMutationCache()
        .build(client, {
          mutationKey: ["tasks", "pin"],
          mutationFn: (input: { pinned: boolean }) => Promise.resolve(input),
          meta: { actionNotification: silent ? false : {} },
        })
        .execute({ pinned });
    await pin(true);
    await pin(false, true);
    await pin(false);
    expect(toast.success.mock.calls).toEqual([["任务已置顶"], ["已取消任务置顶"]]);
  });

  it("normalizes direct action results through the same root channel", () => {
    notifyActionSuccess("项目已添加");
    notifyActionError(new Error("fatal: not a git repository"));

    expect(toast.success).toHaveBeenCalledWith("项目已添加");
    expect(toast.error).toHaveBeenCalledWith("fatal: not a git repository");
  });
});
