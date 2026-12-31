import { findUnsupportedInputModality, toPromptSubmissionError } from "@codexly/frontend-core/composer-submission";
import { describe, expect, it, vi } from "vitest";

import { NativeCommandError } from "../../../platform/tauri/native-invoke.js";
import {
  createComposerSubmission,
} from "@codexly/workbench/workbench-composer-submission";

const activeSettings = {
  approvalPolicy: "never" as const,
  approvalsReviewer: "user" as const,
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  sandboxMode: "workspace-write" as const,
};

const selectedModel = {
  defaultReasoningEffort: "high",
  description: "",
  displayName: "GPT",
  id: "gpt-5.6-sol",
  inputModalities: ["text", "image"],
  isDefault: true,
  supportedReasoningEfforts: [{ description: "", id: "high" }],
};

describe("toPromptSubmissionError", () => {
  it.each([
    ["GOAL_OBJECTIVE_REQUIRED", "composer.goalObjectiveRequired"],
    ["GOAL_OBJECTIVE_TOO_LONG", "composer.goalObjectiveTooLong"],
    ["GOAL_STRUCTURED_INPUT_UNSUPPORTED", "composer.goalStructuredInputUnsupported"],
  ])("renders the native Goal rejection %s", (code, key) => {
    expect(toPromptSubmissionError(new NativeCommandError(code, "native rejection"), (value) => value))
      .toMatchObject({ code, message: key });
  });

  it("maps a busy Codex thread to an actionable localized message", () => {
    const error = toPromptSubmissionError(
      new NativeCommandError(
        "CODEX_THREAD_BUSY",
        "Codex thread is active in another session",
      ),
      (key) => (key === "composer.threadBusy" ? "该任务正在另一个 Codex 会话中运行" : key),
    );

    expect(error.message).toBe("该任务正在另一个 Codex 会话中运行");
  });

  it("preserves ordinary Error instances", () => {
    const source = new Error("request timeout");

    expect(toPromptSubmissionError(source, (key) => key)).toBe(source);
  });
});

describe("findUnsupportedInputModality", () => {
  it("allows unknown capabilities while respecting explicitly empty capabilities", () => {
    const attachments = [
      { kind: "image", mediaType: "image/png", name: "diagram.png" },
      { kind: "file", mediaType: "audio/mpeg", name: "recording.mp3" },
    ];
    expect(findUnsupportedInputModality(attachments, undefined)).toBeUndefined();
    expect(findUnsupportedInputModality(attachments, [])).toBe("image");
    expect(findUnsupportedInputModality(attachments.slice(1), [])).toBeUndefined();
  });

  it("uses model/list input modalities for structured media", () => {
    expect(
      findUnsupportedInputModality(
        [{ kind: "image", mediaType: "image/png", name: "diagram.png" }],
        ["text"],
      ),
    ).toBe("image");
    expect(
      findUnsupportedInputModality(
        [{ kind: "file", mediaType: "audio/mpeg", name: "recording.mp3" }],
        ["text", "image"],
      ),
    ).toBeUndefined();
    expect(
      findUnsupportedInputModality(
        [{ kind: "file", mediaType: "application/pdf", name: "report.pdf" }],
        ["text"],
      ),
    ).toBeUndefined();
  });
});

describe("createComposerSubmission", () => {
  it.each(["", "请分析这张图片"])("submits pasted images when a custom catalog omits input modalities (%s)", async (text) => {
    const attachment = {
      id: "/cache/image.png",
      kind: "image" as const,
      mediaType: "image/png",
      name: "image.png",
      size: 4,
    };
    const file = new File(["test"], attachment.name, { type: attachment.mediaType });
    const uploadAttachment = vi.fn(async () => ({ attachment }));
    const capture = vi.fn(async () => undefined);
    const setMutationError = vi.fn();
    const content = text === "" ? [] : [{ type: "text" as const, text }];
    // 标准 /models 目录可以省略输入能力；测试保留缺省值，覆盖真实原生响应。
    const { inputModalities: _inputModalities, ...customModel } = selectedModel;
    const submit = createComposerSubmission({
      activeSettings,
      selectedModel: customModel,
      selectedReasoningEffort: "high",
      canSubmit: true,
      canSteer: false,
      state: "idle",
      followUpBehavior: "queue",
      projectId: "project-a",
      routeScope: "project-a:task-a",
      promptContent: content,
      skillEditorRef: { current: null },
      client: { uploadAttachment },
      onCaptureSubmission: capture,
      turnControlsDisabled: false,
      fastMode: false,
      controller: {
        actionLock: { run: async (action: () => Promise<boolean>) => action() },
        attachmentUploadPromises: { current: new Map() },
        uploadedAttachments: { current: new Map() },
        uploadAttempts: { current: new Map() },
        isCurrentScope: () => true,
        setIsSubmitting: vi.fn(),
        setMutationError,
      },
    } as unknown as Parameters<typeof createComposerSubmission>[0]);

    await expect(submit({
      text,
      files: [{ ...attachment, id: "pasted-image", file, previewUrl: "blob:image", source: "browser" }],
    })).resolves.toBe(true);
    expect(uploadAttachment).toHaveBeenCalledExactlyOnceWith(
      "project-a",
      { content: file, kind: "image", name: "image.png" },
      { idempotencyKey: expect.any(String) },
    );
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      { attachments: [{id:attachment.id}], skills: [], text, type: "prompt" },
      expect.objectContaining({ model: customModel.id }),
      [attachment],
    );
    expect(setMutationError).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("clears an accepted prompt before native completion and restores it on rejection", async () => {
    let rejectSubmission: (error: Error) => void = () => {};
    const submitPrompt = vi.fn(() => new Promise<never>((_resolve, reject) => {
      rejectSubmission = reject;
    }));
    const clearComposerInput = vi.fn();
    const restoreComposerInput = vi.fn();
    const onDirectSubmission = vi.fn();
    const onSubmissionFailed = vi.fn();
    const content = [{ text: "提交内容", type: "text" as const }];
    const options: Parameters<typeof createComposerSubmission>[0] = {
      activeSettings,
      activeTaskId: "task-a",
      activeTurnId: undefined,
      activeUserMessageIds: [],
      canSteer: false,
      canSubmit: true,
      clearComposerInput,
      restoreComposerInput,
      client: { submitTask: submitPrompt } as never,
      composerMode: undefined,
      controller: {
        actionLock: { run: async (action: () => Promise<unknown>) => action() },
        attachmentUploadPromises: { current: new Map() },
        isCurrentScope: () => true,
        setIsSubmitting: vi.fn(),
        setMutationError: vi.fn(),
        setPendingTaskState: vi.fn(),
        setSubmittedTurnState: vi.fn(),
        startTaskAttempt: { current: undefined },
        startTurnAttempt: { current: undefined },
        steerTurnAttempt: { current: undefined },
        uploadAttempts: { current: new Map() },
        uploadedAttachments: { current: new Map() },
      } as never,
      fastMode: false,
      followUpBehavior: "queue",
      editingQueuedSubmission:false, supportsSkills:false,notifyActionError:vi.fn(),
      isCurrentSubmissionTarget: () => true,
      onCaptureSubmission: undefined,
      onDirectSubmission,
      onSubmissionFailed,
      onGoalStarted: vi.fn(),
      onSteerAccepted: vi.fn(),
      onTaskCreated: undefined,
      onTaskStarted: vi.fn(),
      onTurnStarted: undefined,
      pendingTask: undefined,
      projectId: "project-a",
      promptContent: content,
      routeScope: "project-a:task-a",
      saveQueuedSubmission: vi.fn(),
      selectedModel,
      selectedReasoningEffort: "high",
      skillEditorRef: { current: { getContent: () => content } } as never,
      state: "idle",
      taskId: "task-a",
      t: (key) => key,
      turnControlsDisabled: false,
    };

    const waiting = createComposerSubmission({ ...options, activeSettings: undefined });
    expect(await waiting({ files: [], text: "提交内容" })).toBe(false);
    expect(clearComposerInput).not.toHaveBeenCalled();
    expect(onDirectSubmission).not.toHaveBeenCalled();
    expect(submitPrompt).not.toHaveBeenCalled();

    const saveQueuedSubmission = vi.fn(async () => true);
    const edit = createComposerSubmission({ ...options, editingQueuedSubmission: true, saveQueuedSubmission });
    expect(await edit({ files: [], text: "提交内容" })).toBe(true);
    expect(saveQueuedSubmission).toHaveBeenCalledOnce();
    expect(onDirectSubmission).not.toHaveBeenCalled();
    expect(submitPrompt).not.toHaveBeenCalled();
    clearComposerInput.mockClear();

    const submit = createComposerSubmission(options);
    const result = submit({ files: [], text: "提交内容" });
    await vi.waitFor(() => expect(submitPrompt).toHaveBeenCalledOnce());
    expect(clearComposerInput).toHaveBeenCalledOnce();
    expect(onDirectSubmission).toHaveBeenCalledWith({ files: [], skills: [], text: "提交内容" });

    rejectSubmission(new Error("native failure"));
    await expect(result).resolves.toBe(false);
    expect(onSubmissionFailed).toHaveBeenCalledOnce();
    expect(restoreComposerInput).toHaveBeenCalledWith(content, [], true);
  });

  it("passes Unicode Goal input to native validation without UTF-16 rejection", async () => {
    const capture = vi.fn(async () => undefined);
    const setMutationError = vi.fn();
    const submit = createComposerSubmission({
      activeSettings,
      selectedModel,
      selectedReasoningEffort: "high",
      composerMode: "goal",
      t: (key: string) => key,
      onCaptureSubmission: capture,
      turnControlsDisabled: false,
      fastMode: false,
      controller: {
        actionLock: { run: async (action: () => Promise<boolean>) => action() },
        isCurrentScope: () => true,
        setIsSubmitting: vi.fn(),
        setMutationError,
      },
    } as unknown as Parameters<typeof createComposerSubmission>[0]);
    await expect(submit({files: [], text: "🦀".repeat(4001)}, [], {forceAction:"start"})).resolves.toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(setMutationError).toHaveBeenCalledWith(new Error("composer.goalObjectiveTooLong"));
    setMutationError.mockClear();
    const text = "🦀".repeat(4000);
    await expect(submit({ files: [], text }, [], { forceAction: "start" })).resolves.toBe(true);
    expect(capture).toHaveBeenCalledWith(
      { attachments: [], skills: [], text, type: "prompt" },
      expect.objectContaining({ goalMode: true }),
      [],
    );
    expect(setMutationError).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("恢复图片追加预览时使用任务附件路由并清空编辑框", async () => {
    const clearComposerInput = vi.fn();
    const onSteerAccepted = vi.fn();
    const steerTurn = vi.fn(async () => ({
      status: "accepted" as const,
      taskId: "task-a",
      turnId: "turn-a",
    }));
    const attachment = {
      detail: "auto" as const,
      id: "asset-a",
      kind: "image" as const,
      mediaType: "image/png",
      name: "diagram.png",
      size: 4,
    };
    const submit = createComposerSubmission({
      activeSettings,
      activeTaskId: "task-a",
      activeTurnId: "turn-a",
      activeUserMessageIds: [],
      canSteer: true,
      canSubmit: true,
      clearComposerInput,
      client: { steerTurn,getTaskAttachmentUrl:(project:string,task:string,id:string)=>"task-attachment://localhost/v1/projects/"+project+"/tasks/"+task+"/attachments/"+id } as never,
      composerMode: undefined,
      controller: {
        actionLock: { run: async (action: () => Promise<unknown>) => action() },
        attachmentUploadPromises: { current: new Map() },
        interruptAttempt: { current: undefined },
        isCurrentScope: () => true,
        setIsSubmitting: vi.fn(),
        setMutationError: vi.fn(),
        setPendingTaskState: vi.fn(),
        setSubmittedTurnState: vi.fn(),
        startTaskAttempt: { current: undefined },
        startTurnAttempt: { current: undefined },
        steerTurnAttempt: { current: undefined },
        uploadAttempts: { current: new Map() },
        uploadedAttachments: { current: new Map() },
      } as never,
      fastMode: false,
      followUpBehavior: "steer",
      editingQueuedSubmission:false, supportsSkills:false,notifyActionError:vi.fn(),
      isCurrentSubmissionTarget: (projectId, taskId) =>
        projectId === "project-a" && taskId === "task-a",
      onCaptureSubmission: undefined,
      onDirectSubmission: vi.fn(),
      onGoalStarted: vi.fn(),
      onSteerAccepted,
      onTaskCreated: undefined,
      onTaskStarted: vi.fn(),
      onTurnStarted: undefined,
      pendingTask: undefined,
      projectId: "project-a",
      promptContent: [],
      routeScope: "project-a:draft:/workspace",
      saveQueuedSubmission: vi.fn(),
      selectedModel,
      selectedReasoningEffort: "high",
      skillEditorRef: { current: { getContent: () => [] } } as never,
      state: "running",
      taskId: "task-a",
      t: (key) => key,
      turnControlsDisabled: false,
    });

    await expect(
      submit({
        files: [
          {
            ...attachment,
            attachment,
            previewUrl: "asset://diagram.png",
            source: "host",
          },
        ],
        text: "",
      }),
    ).resolves.toBe(true);

    expect(steerTurn).toHaveBeenCalledOnce();
    expect(clearComposerInput).toHaveBeenCalledOnce();
    expect(onSteerAccepted).toHaveBeenCalledWith(expect.objectContaining({ files:[expect.objectContaining({ previewUrl:expect.stringContaining("/v1/projects/project-a/tasks/task-a/attachments/asset-a") })] }));
  });
});
