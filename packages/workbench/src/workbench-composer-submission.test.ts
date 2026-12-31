import { describe, expect, it, vi } from "vitest";
import { acpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import type { AgentItem } from "@codexly/protocol";

import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { retainAcceptedSteerPrompt } from "@codexly/ui/core/composer-queue-state";
import { createPromptSkillContent } from "@codexly/frontend-core/prompt-content";
import { createComposerSubmission } from "./workbench-composer-submission.js";

type ComposerSubmissionOptions = Parameters<typeof createComposerSubmission>[0];

const settings = {
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  sandboxMode: "workspace-write",
} as const;

const model = {
  defaultReasoningEffort: "high",
  description: "适合复杂编码任务",
  displayName: "GPT-5.6 Sol",
  id: "gpt-5.6-sol",
  isDefault: true,
  supportedReasoningEfforts: [{ description: "深入分析", id: "high" }],
} as const;

const task = {
  id: "task-created",
  pinned: false,
  projectId: "codexly",
  title: "新任务",
  updatedAt: "2026-08-11T00:00:00.000Z",
} as const;

const turn: Awaited<ReturnType<ComposerSubmissionOptions["client"]["startTurn"]>>["turn"] = {
  completedAt: null,
  error: null,
  id: "turn-created",
  items: [],
  startedAt: "2026-08-11T00:00:00.000Z",
  status: "running",
};

const checkpoint = { sequence: 12, sessionId: "session-created" } as const;

function createHarness(overrides: Partial<ComposerSubmissionOptions> = {}) {
  const promptContent = overrides.promptContent ?? createPromptSkillContent("提交内容");
  const setIsSubmitting = vi.fn();
  const setMutationError = vi.fn();
  const setPendingTaskState = vi.fn();
  const setSubmittedTurnState = vi.fn();
  const submitTask = vi.fn<ComposerSubmissionOptions["client"]["submitTask"]>(() =>
    Promise.resolve({ checkpoint, createdTask: task, taskId: task.id, turn }),
  );
  const steerTurn = vi.fn<ComposerSubmissionOptions["client"]["steerTurn"]>(() =>
    Promise.resolve({ status: "accepted", taskId: "task-1", turnId: "turn-1" }),
  );
  const uploadAttachment = vi.fn<ComposerSubmissionOptions["client"]["uploadAttachment"]>(() =>
    Promise.resolve({
      attachment: {
        id: "attachment-1",
        kind: "image",
        mediaType: "image/png",
        name: "screen.png",
        size: 6,
      },
    }),
  );
  const clearComposerInput = vi.fn();
  const saveQueuedSubmission = vi.fn(() => Promise.resolve(true));
  const skillEditor = {
    focus: vi.fn(),
    getContent: vi.fn(() => promptContent),
    replace: vi.fn(),
  };
  const controller = {
    actionLock: createAsyncActionLock(),
    isCurrentScope: vi.fn(() => true),
    setIsSubmitting,
    setMutationError,
    setPendingTaskState,
    setSubmittedTurnState,
    startTurnAttempt: { current: undefined },
    steerTurnAttempt: { current: undefined },
    uploadAttempts: { current: new Map() },
    attachmentUploadPromises: { current: new Map() },
    uploadedAttachments: { current: new Map() },
  };
  const onTaskCreated = vi.fn();
  const onTaskStarted = vi.fn();
  const onTurnStarted = vi.fn();
  const options = {
    activeSettings: settings,
    activeTaskId: undefined,
    activeTurnId: undefined,
    canSteer: false,
    canSubmit: true,
    clearComposerInput,
    activeUserMessageIds: [],
    client: {
      submitTask,
      steerTurn,
      uploadAttachment,
      getTaskAttachmentUrl: (project: string, taskId: string, id: string) =>
        "/v1/projects/" + project + "/tasks/" + taskId + "/attachments/" + id,
    },
    isCurrentSubmissionTarget: () => true,
    supportsSkills: false,
    notifyActionError: vi.fn(),
    composerMode: undefined,
    controller,
    editingQueuedSubmission: false,
    followUpBehavior: "queue",
    onDirectSubmission: vi.fn(),
    onGoalStarted: vi.fn(),
    onSteerAccepted: vi.fn(),
    onRequestNotificationPermission: vi.fn(),
    onTaskCreated,
    onTaskStarted,
    onTurnStarted,
    pendingTask: undefined,
    projectId: "codexly",
    promptContent,
    routeScope: "codexly:draft",
    selectedModel: model,
    selectedReasoningEffort: "high",
    saveQueuedSubmission,
    skillEditorRef: { current: skillEditor },
    state: "idle",
    taskId: undefined,
    t: (key: string) => key,
    turnControlsDisabled: false,
    ...overrides,
  } as ComposerSubmissionOptions;

  return {
    controller,
    clearComposerInput,
    onTaskCreated,
    onTaskStarted,
    onTurnStarted,
    saveQueuedSubmission,
    skillEditor,
    submitTask,
    steerTurn,
    submit: createComposerSubmission(options),
    uploadAttachment,
  };
}

describe("createComposerSubmission", () => {
  it("批量发附件时只并行上传一部分，完成顺序不改变消息中的文件顺序", async () => {
    const h = createHarness();
    const files = Array.from({ length: 9 }, (_, i) => {
      const file = new File(["data"], String(i) + ".txt", { type: "text/plain" });
      return {
        file,
        id: file.name,
        kind: "file",
        mediaType: file.type,
        name: file.name,
        previewUrl: "",
        size: file.size,
        source: "browser",
      } as const;
    });
    const first = Promise.withResolvers<undefined>();
    let active = 0;
    let peak = 0;
    h.uploadAttachment.mockImplementation(async (_, { name }) => {
      peak = Math.max(peak, ++active);
      if (name === files[0]?.name) await first.promise;
      else await Promise.resolve();
      active--;
      return { attachment: { id: name, name, size: 4, kind: "file", mediaType: "text/plain" } };
    });
    const pending = h.submit({ files, text: "检查文件" });
    await vi.waitFor(() => {
      expect(h.uploadAttachment).toHaveBeenCalledTimes(files.length);
    });
    first.resolve(undefined);
    await pending;
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(h.submitTask.mock.calls[0]?.[1]).toMatchObject({
      input: { attachments: files.map(({ id }) => ({ id })) },
    });
  });

  it("上传前拒绝模型不支持的图片，同一附件并发解析只上传一次", async () => {
    const file = new File(["image"], "image.png", { type: "image/png" });
    const image = {
      file,
      id: "img",
      kind: "image",
      mediaType: file.type,
      name: file.name,
      previewUrl: "blob:test",
      size: file.size,
      source: "browser",
    } as const;
    const blocked = createHarness({
      selectedModel: {
        ...model,
        supportedReasoningEfforts: [...model.supportedReasoningEfforts],
        inputModalities: ["text"],
      },
    });
    expect(await blocked.submit({ files: [image], text: "检查" })).toBe(false);
    expect(blocked.uploadAttachment).not.toHaveBeenCalled();
    const allowed = createHarness();
    await allowed.submit({ files: [image, image], text: "检查" });
    expect(allowed.uploadAttachment).toHaveBeenCalledOnce();
  });

  it("非 ACP 设置未就绪时保留草稿且不创建提交占位", async () => {
    const onDirectSubmission = vi.fn();
    const h = createHarness({ activeSettings: undefined, onDirectSubmission });
    expect(await h.submit({ files: [], text: "提交内容" })).toBe(false);
    expect(h.clearComposerInput).not.toHaveBeenCalled();
    expect(onDirectSubmission).not.toHaveBeenCalled();
    expect(h.controller.setIsSubmitting).not.toHaveBeenCalled();
    expect(h.submitTask).not.toHaveBeenCalled();
  });

  it("ACP 使用当前会话发送，不依赖旧模型和思考档位", async () => {
    const send = vi.fn(() => Promise.resolve({ taskId: "task-1", turn, checkpoint }));
    const h = createHarness({
      taskId: "task-1",
      activeTaskId: "task-1",
      promptContent: createPromptSkillContent("继续"),
      activeSettings: undefined,
      selectedModel: undefined,
      selectedReasoningEffort: undefined,
      acp: { controls: null, isBusy: false, submit: send },
    });
    expect(await h.submit({ files: [], text: "继续" })).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ text: "继续" }),
      expect.any(String),
    );
    expect(h.submitTask).not.toHaveBeenCalled();
  });
  it("ACP 回执未知后同一输入复用提交键，确认成功后相同正文重新分配", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("结果未知"), { code: "SUBMISSION_OUTCOME_UNKNOWN" }),
      )
      .mockResolvedValue({ taskId: "task-retry", turn, checkpoint });
    const message = { files: [], text: "继续" };
    const h = createHarness({
      taskId: "task-retry",
      activeTaskId: "task-retry",
      promptContent: createPromptSkillContent(message.text),
      acp: { controls: null, isBusy: false, submit: send },
    });
    expect(await h.submit(message)).toBe(false);
    expect(await h.submit(message)).toBe(true);
    expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
    expect(send.mock.calls[0]?.[1]).toEqual(expect.any(String));
    expect(send.mock.calls[1]?.[1]).toBe(send.mock.calls[0]?.[1]);
    expect(await h.submit(message)).toBe(true);
    expect(send.mock.calls[2]?.[1]).not.toBe(send.mock.calls[1]?.[1]);
  });
  it("clears an immediate prompt before the server responds and restores it on rejection", async () => {
    let rejectSubmission: ((error: Error) => void) | undefined;
    const submitTask = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectSubmission = reject;
        }),
    );
    const clearComposerInput = vi.fn();
    const restoreComposerInput = vi.fn();
    const onDirectSubmission = vi.fn();
    const onSubmissionFailed = vi.fn();
    const promptContent = createPromptSkillContent("提交内容");
    const harness = createHarness({
      clearComposerInput,
      restoreComposerInput,
      client: { submitTask } as unknown as ComposerSubmissionOptions["client"],
      onDirectSubmission,
      onSubmissionFailed,
      promptContent,
    });

    const result = harness.submit({ files: [], text: "提交内容" });
    await vi.waitFor(() => {
      expect(submitTask).toHaveBeenCalledOnce();
    });
    expect(clearComposerInput).toHaveBeenCalledOnce();
    expect(onDirectSubmission).toHaveBeenCalledWith({ files: [], skills: [], text: "提交内容" });

    rejectSubmission?.(new Error("request failed"));
    await expect(result).resolves.toBe(false);
    expect(onSubmissionFailed).toHaveBeenCalledOnce();
    expect(restoreComposerInput).toHaveBeenCalledWith(promptContent, [], true);
  });

  it("captures a scheduled prompt without starting a task", async () => {
    const onCaptureSubmission = vi.fn(() => Promise.resolve());
    const harness = createHarness({ onCaptureSubmission });

    await expect(harness.submit({ files: [], text: "提交内容" })).resolves.toBe(true);

    expect(onCaptureSubmission).toHaveBeenCalledWith(
      { attachments: [], skills: [], text: "提交内容", type: "prompt" },
      settings,
      [],
    );
    expect(harness.submitTask).not.toHaveBeenCalled();
  });

  it("rejects an empty Goal objective before starting a mutation", async () => {
    const harness = createHarness({
      composerMode: "goal",
      promptContent: createPromptSkillContent("   "),
    });

    const submitted = await harness.submit({ files: [], text: "   " });

    expect(submitted).toBe(false);
    expect(harness.controller.setMutationError).toHaveBeenCalledWith(
      new Error("composer.goalObjectiveRequired"),
    );
    expect(harness.submitTask).not.toHaveBeenCalled();
  });

  it("queues a follow-up and clears the active draft while a Turn is running", async () => {
    const onDirectSubmission = vi.fn();
    const harness = createHarness({
      activeTaskId: "task-1",
      activeTurnId: "turn-1",
      canSteer: true,
      onDirectSubmission,
      promptContent: createPromptSkillContent("排队处理"),
      state: "running",
      taskId: "task-1",
    });

    const submitted = await harness.submit({ files: [], text: "排队处理" });

    expect(submitted).toBe(true);
    expect(harness.saveQueuedSubmission).toHaveBeenCalledWith({
      attachments: [],
      skills: [],
      text: "排队处理",
      type: "prompt",
    });
    expect(harness.clearComposerInput).toHaveBeenCalledOnce();
    expect(harness.submitTask).not.toHaveBeenCalled();
    expect(onDirectSubmission).not.toHaveBeenCalled();
  });

  it("updates an edited queue item after the active Turn has completed", async () => {
    const harness = createHarness({
      editingQueuedSubmission: true,
      promptContent: createPromptSkillContent("编辑后的内容"),
      state: "idle",
      taskId: "task-1",
    });

    const submitted = await harness.submit({ files: [], text: "编辑后的内容" });

    expect(submitted).toBe(true);
    expect(harness.saveQueuedSubmission).toHaveBeenCalledOnce();
    expect(harness.submitTask).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "引导回执跨越草稿路由变化时仅清理原任务已发送的输入 (仍是同一任务 %s)",
    async (sameTask) => {
      const onSteerAccepted = vi.fn();
      const harness = createHarness({
        activeTaskId: "task-1",
        activeTurnId: "turn-1",
        canSteer: true,
        followUpBehavior: "steer",
        state: "running",
        onSteerAccepted,
        isCurrentSubmissionTarget: (projectId: string, taskId: string) =>
          sameTask && projectId === "codexly" && taskId === "task-1",
      });
      harness.steerTurn.mockImplementationOnce(() => {
        harness.controller.isCurrentScope.mockReturnValue(false);
        return Promise.resolve({ status: "accepted", taskId: "task-1", turnId: "turn-1" });
      });
      await expect(harness.submit({ files: [], text: "提交内容" })).resolves.toBe(true);
      expect(harness.clearComposerInput).toHaveBeenCalledTimes(sameTask ? 1 : 0);
      expect(onSteerAccepted).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "从旧草稿提交时按后台能力保留可见技能引用 (支持技能 %s)",
    async (supportsSkills) => {
      const skill = {
        id: "review",
        name: "review",
        displayName: "Review",
        description: "",
        scope: "system" as const,
      };
      const harness = createHarness({
        supportsSkills,
        promptContent: [
          { type: "skill", skill },
          { type: "text", text: " 继续" },
        ],
      });
      await expect(harness.submit({ files: [], text: "$review 继续" })).resolves.toBe(true);
      expect(harness.submitTask.mock.calls[0]?.[1]).toMatchObject({
        input: {
          text: "$review 继续",
          skills: supportsSkills ? [{ id: "review", name: "review" }] : [],
        },
      });
    },
  );

  it("tracks a directly accepted steer until its user message arrives", async () => {
    const onSteerAccepted = vi.fn();
    const harness = createHarness({
      activeTaskId: "task-1",
      activeTurnId: "turn-1",
      canSteer: true,
      followUpBehavior: "steer",
      onSteerAccepted,
      promptContent: createPromptSkillContent("补充失败测试"),
      state: "running",
      taskId: "task-1",
    });

    const submitted = await harness.submit({ files: [], text: "补充失败测试" });

    expect(submitted).toBe(true);
    expect(harness.steerTurn).toHaveBeenCalledOnce();
    const key = harness.steerTurn.mock.calls[0]?.[4]?.idempotencyKey;
    if (key === undefined) throw new Error("Steering request has no idempotency key");
    expect(onSteerAccepted).toHaveBeenCalledWith({
      files: [],
      messageId: acpSteeringMessageId("turn-1", "direct", key),
      skills: [],
      text: "补充失败测试",
      turnId: "turn-1",
      userMessageIds: [],
    });
  });

  it("clears a sent image steer when its history message arrives before the response", async () => {
    const onSteerAccepted = vi.fn<ComposerSubmissionOptions["onSteerAccepted"]>();
    const harness = createHarness({
      activeTaskId: "task-1",
      activeTurnId: "turn-1",
      canSteer: true,
      followUpBehavior: "steer",
      onSteerAccepted,
      state: "running",
      taskId: "task-1",
    });
    const file = new File(["screen"], "screen.png", { type: "image/png" });

    await harness.submit({
      files: [
        {
          file,
          id: "browser-image-1",
          kind: "image",
          mediaType: file.type,
          name: file.name,
          previewUrl: "blob:screen-preview",
          size: file.size,
          source: "browser",
        },
      ],
      text: "检查截图",
    });

    expect(onSteerAccepted).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [
          expect.objectContaining({
            id: "attachment-1",
            previewUrl: "/v1/projects/codexly/tasks/task-1/attachments/attachment-1",
            source: "host",
          }),
        ],
      }),
    );
    const accepted = onSteerAccepted.mock.calls[0]?.[0];
    if (accepted?.messageId === undefined) throw new Error("Steering message has no ID");
    const historyMessage = {
      id: accepted.messageId,
      type: "message",
      role: "user",
      text: "检查截图",
      attachments: [
        { id: "history-id", kind: "image", mediaType: "image/png", name: "screen.png", size: 6 },
      ],
    } satisfies AgentItem;
    expect(
      retainAcceptedSteerPrompt([], accepted, () => "unused", {
        itemKeysByTurnId: { "turn-1": [historyMessage.id] },
        getItemByKey: () => historyMessage,
        turnsById: {},
      }),
    ).toEqual([]);
  });

  it("creates a new Task and starts its first Turn with one submission", async () => {
    const harness = createHarness();

    const submitted = await harness.submit({ files: [], text: "提交内容" });

    expect(submitted).toBe(true);
    expect(harness.submitTask).toHaveBeenCalledWith(
      "codexly",
      {
        type: "prompt",
        input: { attachments: [], skills: [], text: "提交内容", type: "prompt" },
        options: settings,
      },
      expect.any(Object),
    );
    expect(harness.submitTask.mock.calls[0]?.[2]?.idempotencyKey).toMatch(/\S/u);
    expect(harness.onTaskCreated).toHaveBeenCalledWith(task);
    expect(harness.onTurnStarted).toHaveBeenCalledWith(turn, expect.any(Object), []);
    expect(harness.onTaskStarted).toHaveBeenCalledWith(
      task,
      turn,
      expect.any(Object),
      settings,
      [],
      checkpoint,
    );
    expect(harness.controller.setSubmittedTurnState).toHaveBeenCalledWith({
      scope: "codexly:draft",
      turnId: turn.id,
    });
  });

  it("submits the live multiline editor text when the form value is stale", async () => {
    const harness = createHarness();
    harness.skillEditor.getContent.mockReturnValue(createPromptSkillContent("第一行\n第二行"));

    const submitted = await harness.submit({ files: [], text: "第一行" });

    expect(submitted).toBe(true);
    expect(harness.submitTask).toHaveBeenCalledWith(
      "codexly",
      {
        type: "prompt",
        input: { attachments: [], skills: [], text: "第一行\n第二行", type: "prompt" },
        options: settings,
      },
      expect.any(Object),
    );
  });
});
